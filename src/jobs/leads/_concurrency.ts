/**
 * Executa as tasks com no máximo `limit` em voo, na ordem da lista.
 * Nunca rejeita: efeito colateral que falha não pode derrubar o chunk.
 *
 * O worker-leads roda com concurrency 5 sobre um pool de 10 conexões;
 * 2-3 em voo por job deixa margem para a query principal do chunk e para
 * os outros jobs.
 */
export async function runWithConcurrency(
  tasks: (() => Promise<unknown>)[],
  limit: number,
): Promise<void> {
  if (tasks.length === 0) return;
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, tasks.length) },
    async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        try {
          await task();
        } catch {
          // Já logado pelo próprio task; aqui é só a rede de segurança.
        }
      }
    },
  );
  await Promise.all(workers);
}

/** Fila de efeitos de um job inteiro. */
export type EffectQueue = {
  /** Enfileira e volta na hora. */
  push(tasks: (() => Promise<unknown>)[]): void;
  /** Resolve quando não há nada em voo nem esperando. */
  idle(): Promise<void>;
};

/**
 * No máximo `limit` efeitos em voo, somando tudo o que for enfileirado, na
 * ordem de chegada. Como em `runWithConcurrency`, efeito que falha não rejeita.
 */
export function createEffectQueue(limit: number): EffectQueue {
  const waiting: (() => Promise<unknown>)[] = [];
  const idleWaiters: (() => void)[] = [];
  let running = 0;
  const next = (): void => {
    while (running < limit && waiting.length > 0) {
      const task = waiting.shift()!;
      running++;
      void Promise.resolve()
        .then(task)
        .catch(() => {})
        .then(() => {
          running--;
          next();
        });
    }
    if (running === 0) for (const done of idleWaiters.splice(0)) done();
  };
  return {
    push(tasks) {
      waiting.push(...tasks);
      next();
    },
    idle: () =>
      running === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)),
  };
}
