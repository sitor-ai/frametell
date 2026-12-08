/** a decision model: typed questions about a piece of state, answered with probabilities instead of text (Vercel AI
 *  Gateway's Decisions API, TypeSafe AI's Jev by default). A run asks one where it must sort what the user said into a
 *  route; no answer (no decider, the service down or slow) is the caller's to take as the careful route */
export type Question =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'boolean'; instructions: string; criteria?: { true: string; false: string } };
export type Answer =
  | { type: 'choice'; choice: string; probabilities: Record<string, number> }
  | { type: 'boolean'; probability: number };

export interface Decider {
  /** every question answered against the same state, in one round trip; undefined when no answer came for all of them */
  ask(state: unknown, questions: Record<string, Question>, signal?: AbortSignal): Promise<Record<string, Answer> | undefined>;
}

/** the option `criteria` names that fits `state` best, and how sure it is (0–1); undefined when none came */
export async function choose(d: Decider | undefined, state: unknown, instructions: string, criteria: Record<string, string>, signal?: AbortSignal): Promise<{ choice: string; p: number } | undefined> {
  const a = (await d?.ask(state, { q: { type: 'choice', instructions, criteria } }, signal))?.q;
  if (a?.type !== 'choice' || !(a.choice in criteria)) return undefined;
  return { choice: a.choice, p: a.probabilities?.[a.choice] ?? 0 };
}

/** a question as the Decisions API takes it: a choice with its options, or a predicate (a yes/no, its criteria folded in) */
export function decisionQuestion(name: string, q: Question) {
  if (q.type === 'choice') return { type: 'choice' as const, name, instructions: q.instructions, choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description })) };
  const c = q.criteria;
  return { type: 'predicate' as const, name, instructions: c ? `${q.instructions}\nTrue: ${c.true}\nFalse: ${c.false}` : q.instructions };
}

/** the body of a Decisions API request: the state as JSON (its field names are read too) and every question */
export function decisionBody(model: string, state: unknown, questions: Record<string, Question>) {
  return {
    model,
    input: [{ role: 'user', content: [{ type: 'input_json', data: state }] }],
    questions: Object.entries(questions).map(([name, q]) => decisionQuestion(name, q)),
  };
}

type Answered = { name?: string; type?: string; choice?: string; probability?: number; probabilities?: { value: string; probability: number }[] };
/** the Decisions API's answers, as `Answer`s by question name; undefined unless every question has one of its own type */
export function decisionAnswers(answers: Answered[] | undefined, questions: Record<string, Question>): Record<string, Answer> | undefined {
  const out: Record<string, Answer> = {};
  for (const [name, q] of Object.entries(questions)) {
    const a = answers?.find((x) => x.name === name);
    if (q.type === 'choice') {
      // an option it was not offered is no answer
      if (a?.type !== 'choice' || !a.choice || !(a.choice in q.criteria)) return undefined;
      out[name] = { type: 'choice', choice: a.choice, probabilities: Object.fromEntries((a.probabilities ?? []).map((x) => [x.value, x.probability])) };
    } else {
      if (a?.type !== 'predicate' || typeof a.probability !== 'number') return undefined;
      out[name] = { type: 'boolean', probability: a.probability };
    }
  }
  return out;
}

/** the AI Gateway's Decisions API (or the host's gateway in front of it): one forward pass reads the state and gives
 *  every option a probability, with no text written. Pinned to a release of Jev, so a new one can't change a route
 *  under a running film. (Its /v1/evaluate, which this once used, is deprecated) */
export function gatewayDecider(key: string, o: { baseUrl?: string; model?: string; timeoutMs?: number } = {}): Decider {
  const base = (o.baseUrl || 'https://ai-gateway.vercel.sh').replace(/\/+$/, '').replace(/\/v1$/, '');
  const model = o.model || 'typesafe-ai/jev-1.14.0';
  return {
    async ask(state, questions, signal) {
      // a route is worth a moment, never a wait: ~0.1 s answered, 4 s at most
      const timeout = AbortSignal.timeout(o.timeoutMs ?? 4000);
      try {
        const res = await fetch(`${base}/v1/decisions`, {
          method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          body: JSON.stringify(decisionBody(model, state, questions)),
        });
        if (!res.ok) { console.warn(`[decide] ${res.status}: ${(await res.text()).slice(0, 200)}`); return undefined; }
        return decisionAnswers(((await res.json()) as { answers?: Answered[] }).answers, questions);
      } catch (e) {
        if (signal?.aborted) throw e;
        console.warn(`[decide] no answer: ${(e as Error).message}`);
        return undefined;
      }
    },
  };
}
