import { describe, expect, it } from "vitest";

import { parseWaFlowJsonToCrmScreens } from "@/lib/meta-whatsapp/parse-wa-flow-json";

/** Flow de 2 telas no formato do Flow Builder da Meta (INSCRICAO → NOTAS_ENEM). */
const twoScreenFlow = {
  version: "7.2",
  screens: [
    {
      id: "INSCRICAO",
      title: "Dados para inscrição",
      layout: {
        type: "SingleColumnLayout",
        children: [
          { type: "TextInput", name: "nome_completo", label: "Nome completo", required: true },
          { type: "TextInput", name: "cpf", label: "CPF", required: true },
          { type: "TextInput", name: "email", label: "E-mail", "input-type": "email", required: true },
          {
            type: "Footer",
            label: "Continuar",
            "on-click-action": {
              name: "navigate",
              next: { type: "screen", name: "NOTAS_ENEM" },
              payload: {
                nome_completo: "${form.nome_completo}",
                cpf: "${form.cpf}",
                email: "${form.email}",
              },
            },
          },
        ],
      },
    },
    {
      id: "NOTAS_ENEM",
      title: "Notas do ENEM",
      terminal: true,
      data: {
        nome_completo: { type: "string", __example__: "x" },
        cpf: { type: "string", __example__: "x" },
        email: { type: "string", __example__: "x" },
      },
      layout: {
        type: "SingleColumnLayout",
        children: [
          {
            type: "DocumentPicker",
            name: "notas_enem",
            label: "Anexar notas do ENEM",
            "min-uploaded-documents": 1,
            "max-uploaded-documents": 3,
          },
          {
            type: "Footer",
            label: "Enviar inscrição",
            "on-click-action": {
              name: "complete",
              payload: {
                name: "${data.nome_completo}",
                cpf: "${data.cpf}",
                email: "${data.email}",
                notas_enem: "${form.notas_enem}",
                origem: "flow_enem",
              },
            },
          },
        ],
      },
    },
  ],
};

describe("parseWaFlowJsonToCrmScreens — flow de várias telas", () => {
  const screens = parseWaFlowJsonToCrmScreens(twoScreenFlow);
  const keys = screens.flatMap((s) => s.fields.map((f) => f.fieldKey));

  it("não repete na última tela os dados repassados (${data.*})", () => {
    expect(screens.map((s) => s.title)).toEqual(["Dados para inscrição", "Notas do ENEM"]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(screens[1]!.fields.map((f) => f.fieldKey)).toEqual(["notas_enem", "origem"]);
  });

  it("usa a chave do `complete` (a do webhook) e mantém o rótulo do componente", () => {
    const first = screens[0]!.fields;
    expect(first.map((f) => f.fieldKey)).toEqual(["name", "cpf", "email"]);
    expect(first[0]).toMatchObject({ label: "Nome completo", required: true });
    expect(first[2]!.fieldType).toBe("EMAIL");
  });

  it("DocumentPicker vira campo DOCUMENT obrigatório", () => {
    expect(screens[1]!.fields[0]).toMatchObject({
      fieldKey: "notas_enem",
      label: "Anexar notas do ENEM",
      fieldType: "DOCUMENT",
      required: true,
    });
  });

  it("flow de 1 tela continua igual", () => {
    const one = parseWaFlowJsonToCrmScreens({
      screens: [
        {
          id: "S1",
          title: "Cadastro",
          layout: {
            children: [
              {
                type: "Form",
                name: "f",
                children: [
                  { type: "TextInput", name: "nome", label: "Nome" },
                  { type: "PhotoPicker", name: "foto", label: "Foto" },
                  {
                    type: "Footer",
                    "on-click-action": {
                      name: "complete",
                      payload: { nome: "${form.nome}", foto: "${form.foto}" },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(one).toEqual([
      {
        title: "Cadastro",
        fields: [
          { fieldKey: "nome", label: "Nome", fieldType: "TEXT", required: false, options: [] },
          { fieldKey: "foto", label: "Foto", fieldType: "PHOTO", required: false, options: [] },
        ],
      },
    ]);
  });
});
