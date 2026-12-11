/**
 * merge-contacts — Funde dois contatos preservando todo o histórico do
 * "primary" e migrando o que dá do "duplicate" antes de removê-lo.
 *
 * Caso de uso real: a Meta às vezes entrega o evento `user_changed_number`
 * tarde demais (depois de já ter caído um inbound do número novo), e o
 * webhook acaba criando dois leads pra mesma pessoa. O operador identifica
 * a duplicata na inbox e dispara o merge — esta função se encarrega de
 * NÃO perder mensagens, deals, notas, atividades, tags e custom fields.
 *
 * Regras:
 *   - O `keepId` é a fonte de verdade. Conflitos de constraint resolvem-se
 *     mantendo o valor do keep e descartando o do remove (ex.: se ambos
 *     têm o mesmo customField preenchido, o do keep prevalece).
 *   - O contato `removeId` é deletado ao final. As relações migradas via
 *     `update` são preservadas; as deletadas pelo `onDelete: Cascade` da
 *     FK do contato (ex.: campaignRecipients sobrepostos) somem junto.
 *   - Tudo roda em uma única transaction — se algo falhar, não fica
 *     contato meio-mesclado.
 */

import { carryContactLastMessage } from "@/lib/conversation-last-message";
import { prisma, type ScopedTx } from "@/lib/prisma";
import { mergeContactVisitorData } from "@/lib/webchat/visitor-data";

export type MergeContactsResult = {
  keptId: string;
  removedId: string;
  moved: {
    conversations: number;
    deals: number;
    activities: number;
    notes: number;
    tags: number;
    customFields: number;
    automationContexts: number;
    whatsappCallEvents: number;
    scheduledWhatsappCalls: number;
    campaignRecipients: number;
    phoneChanges: number;
  };
};

export type MergeContactsError =
  | { kind: "same_id" }
  | { kind: "keep_not_found" }
  | { kind: "remove_not_found" };

/**
 * `contact_proactive_optouts` pode não existir ainda (migração não aplicada, ou
 * rollback): sem a tabela não há pedido a levar. Conferido ANTES da transação,
 * porque um erro de tabela ausente dentro dela aborta a transação inteira no
 * Postgres (a fusão falharia). Outro erro de leitura sobe: a fusão não segue
 * às cegas e apagaria o registro legal pela FK em cascata.
 */
async function optOutTableReady(): Promise<boolean> {
  try {
    await prisma.contactProactiveOptOut.findFirst({ select: { id: true } });
    return true;
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "P2021" || code === "P2022") return false;
    throw err;
  }
}

export async function mergeContacts(
  keepId: string,
  removeId: string,
): Promise<{ ok: true; result: MergeContactsResult } | { ok: false; error: MergeContactsError }> {
  if (keepId === removeId) {
    return { ok: false, error: { kind: "same_id" } };
  }

  const [keep, remove] = await Promise.all([
    prisma.contact.findUnique({
      where: { id: keepId },
      select: { id: true, webchatVisitorId: true, externalId: true },
    }),
    prisma.contact.findUnique({
      where: { id: removeId },
      select: { id: true, webchatVisitorId: true, externalId: true },
    }),
  ]);

  if (!keep) return { ok: false, error: { kind: "keep_not_found" } };
  if (!remove) return { ok: false, error: { kind: "remove_not_found" } };

  const withOptOut = await optOutTableReady();

  const result = await prisma.$transaction(
    async (tx: ScopedTx) => {
      // ── Tags: chave composta (contactId, tagId). Se o keep já tem a
      // mesma tag, descartamos a do remove; senão, repointamos.
      const removeTags = await tx.tagOnContact.findMany({
        where: { contactId: removeId },
        select: { tagId: true },
      });
      let tagsMoved = 0;
      for (const { tagId } of removeTags) {
        const exists = await tx.tagOnContact.findUnique({
          where: { contactId_tagId: { contactId: keepId, tagId } },
          select: { contactId: true },
        });
        if (exists) {
          await tx.tagOnContact.delete({
            where: { contactId_tagId: { contactId: removeId, tagId } },
          });
        } else {
          await tx.tagOnContact.update({
            where: { contactId_tagId: { contactId: removeId, tagId } },
            data: { contactId: keepId },
          });
          tagsMoved++;
        }
      }

      // ── Custom fields: @@unique(contactId, customFieldId). Se o keep
      // já tem valor pra mesma definição, mantém o do keep. Senão, move.
      const removeCustom = await tx.contactCustomFieldValue.findMany({
        where: { contactId: removeId },
        select: { id: true, customFieldId: true },
      });
      let customMoved = 0;
      for (const cf of removeCustom) {
        const exists = await tx.contactCustomFieldValue.findUnique({
          where: {
            contactId_customFieldId: {
              contactId: keepId,
              customFieldId: cf.customFieldId,
            },
          },
          select: { id: true },
        });
        if (exists) {
          await tx.contactCustomFieldValue.delete({ where: { id: cf.id } });
        } else {
          await tx.contactCustomFieldValue.update({
            where: { id: cf.id },
            data: { contactId: keepId },
          });
          customMoved++;
        }
      }

      // ── Campaign recipients: @@unique(campaignId, contactId). Se o
      // keep já está na mesma campanha, mantém o status dele.
      const removeRecipients = await tx.campaignRecipient.findMany({
        where: { contactId: removeId },
        select: { id: true, campaignId: true },
      });
      let recipientsMoved = 0;
      for (const r of removeRecipients) {
        const exists = await tx.campaignRecipient.findUnique({
          where: {
            campaignId_contactId: {
              campaignId: r.campaignId,
              contactId: keepId,
            },
          },
          select: { id: true },
        });
        if (exists) {
          await tx.campaignRecipient.delete({ where: { id: r.id } });
        } else {
          await tx.campaignRecipient.update({
            where: { id: r.id },
            data: { contactId: keepId },
          });
          recipientsMoved++;
        }
      }

      // ── Resto: relações 1:N sem unique composto envolvendo contactId.
      // Para essas basta repointar — Prisma `updateMany` é atômico.
      // Mensagens herdam a migração via Conversation (FK em cascata).
      const conversationsRes = await tx.conversation.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });
      // A última mensagem (Kanban) acompanha as conversas.
      await carryContactLastMessage({ fromContactId: removeId, toContactId: keepId, tx });

      const dealsRes = await tx.deal.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      // Desfecho do negócio na conversa: o negócio segue no contato que fica,
      // então o registro acompanha (a FK em cascata o apagaria no delete).
      await tx.dealConversationOutcome.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      // Pesquisa de satisfação: histórico (notas, opt-out, envio) segue o
      // contato que fica; a FK em cascata o apagaria no delete e quem pediu
      // para não receber voltaria a receber. Unique é por conversa, sem colisão.
      await tx.conversationCsat.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      // Opt-out de mensagens proativas: o pedido é registro legal e a FK em
      // cascata o apagaria. Se qualquer um dos dois estiver bloqueado, o que
      // fica fica bloqueado, com a data mais antiga. A unique é (org, contato).
      // Tabela ausente (migração ainda não aplicada): nada a levar, a fusão segue.
      const rmOptOut = withOptOut ? await tx.contactProactiveOptOut.findFirst({ where: { contactId: removeId } }) : null;
      if (rmOptOut) {
        const keepOptOut = await tx.contactProactiveOptOut.findFirst({ where: { contactId: keepId } });
        if (!keepOptOut) {
          await tx.contactProactiveOptOut.update({ where: { id: rmOptOut.id }, data: { contactId: keepId } });
        } else if (rmOptOut.active && !keepOptOut.active) {
          const { id: _id, contactId: _cid, createdAt: _c, updatedAt: _u, ...carried } = rmOptOut;
          void _id; void _cid; void _c; void _u;
          await tx.contactProactiveOptOut.update({ where: { id: keepOptOut.id }, data: carried });
        } else if (rmOptOut.active && keepOptOut.active && rmOptOut.optedOutAt < keepOptOut.optedOutAt) {
          await tx.contactProactiveOptOut.update({ where: { id: keepOptOut.id }, data: { optedOutAt: rmOptOut.optedOutAt } });
        }
      }

      const activitiesRes = await tx.activity.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      const notesRes = await tx.note.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      const automationCtxRes = await tx.automationContext.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      const callEventsRes = await tx.whatsappCallEvent.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      const scheduledCallsRes = await tx.scheduledWhatsappCall.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      const phoneChangesRes = await tx.contactPhoneChange.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });

      // Visitante do webchat: a sessão do widget acompanha o contato (a FK
      // em cascata apagaria a sessão e o visitante perderia a conversa).
      await tx.webchatSession.updateMany({
        where: { contactId: removeId },
        data: { contactId: keepId },
      });
      // O widget só usa o contato que "nasceu" na sessão (`webchatVisitorId
      // === session.id`, ver lib/webchat/inbound.ts). O operador confirmou
      // que é a mesma pessoa: o visitante passa a ser dono do que ficou —
      // sem isso a próxima mensagem dele abriria um contato novo. Se o que
      // ficou já é de outro visitante, o unique (org, webchatVisitorId)
      // não comporta dois: o do removido fica sem dono.
      if (remove.webchatVisitorId && !keep.webchatVisitorId) {
        await tx.contact.update({ where: { id: removeId }, data: { webchatVisitorId: null } });
        await tx.contact.update({
          where: { id: keepId },
          data: { webchatVisitorId: remove.webchatVisitorId },
        });
      }

      // Webchat v2: contexto vivo e timeline do site acompanham o contato
      // (chave repetida do contexto: vence o estado mais recente).
      await mergeContactVisitorData(tx, keepId, removeId);
      // `externalId` (id do sistema de origem; também a identidade assinada
      // do webchat v2): se só o removido tem, passa para o que fica — senão
      // a próxima identificação do site criaria/acharia o contato errado.
      // Se os dois têm, fica o do keep (unique por org).
      if (remove.externalId && !keep.externalId) {
        await tx.contact.update({ where: { id: removeId }, data: { externalId: null } });
        await tx.contact.update({ where: { id: keepId }, data: { externalId: remove.externalId } });
      }

      // Finalmente, descarta o duplicado. Cascades já não vão derrubar
      // mais nada útil porque já reapontamos tudo.
      await tx.contact.delete({ where: { id: removeId } });

      return {
        keptId: keepId,
        removedId: removeId,
        moved: {
          conversations: conversationsRes.count,
          deals: dealsRes.count,
          activities: activitiesRes.count,
          notes: notesRes.count,
          tags: tagsMoved,
          customFields: customMoved,
          automationContexts: automationCtxRes.count,
          whatsappCallEvents: callEventsRes.count,
          scheduledWhatsappCalls: scheduledCallsRes.count,
          campaignRecipients: recipientsMoved,
          phoneChanges: phoneChangesRes.count,
        },
      } satisfies MergeContactsResult;
    },
    {
      // Merge pode envolver muitas linhas (campanhas grandes, históricos
      // longos). 30s dá folga para repointar tudo num só shot sem
      // bloquear chamadas concorrentes do webhook por muito tempo.
      timeout: 30_000,
    },
  );

  return { ok: true, result };
}
