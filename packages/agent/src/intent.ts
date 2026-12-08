import { choose, type Decider } from './decide.js';
import { routeAsk, routeSystem, type CreditFacts, type FilmFacts, type Lang } from './prompts.js';

/** what a message typed into the film's message box is, as the decision model is asked it */
export const MESSAGE_QUESTION = 'A user typed this into the message box of their explainer video. What is it?';
export const MESSAGE_KINDS = {
  change: 'an instruction for the film: something to make, add, leave out or do differently (how it looks, what is said, its length, voice or style), material or a script to use, or a correction',
  question: 'needs an answer and changes nothing: a question about the film, its progress, time, credits or cost, or how the product works (exporting, styles, voices); thanks, praise, a greeting, or a remark or complaint that names nothing to change',
  both: 'asks for a change and also asks a question',
  go: 'only tells the film, which is waiting for them, to go on: continue, start, go ahead, looks good, fine as it is',
};
export type MessageKind = keyof typeof MESSAGE_KINDS;
/** what a message is: a change for the film, a question (answered with `reply`), both, or a go-ahead while the film waits */
export type MessageRoute = { kind: MessageKind; reply?: string };
/** a message's route as it came over the wire (a host read it), checked: undefined unless its kind is one of ours; a
 *  question with no reply is none */
export function cleanRoute(v: unknown): MessageRoute | undefined {
  const o = v as { kind?: unknown; reply?: unknown } | null | undefined;
  if (typeof o?.kind !== 'string' || !(o.kind in MESSAGE_KINDS)) return undefined;
  const reply = typeof o.reply === 'string' && o.reply.trim() ? o.reply.trim().slice(0, 2000) : undefined;
  if (o.kind === 'question' && !reply) return undefined;
  return { kind: o.kind as MessageKind, ...(reply ? { reply } : {}) };
}
/** how sure the decision model must be of a kind to act on it without the model's reading */
export const MESSAGE_SURE = 0.85;

/** one short answer from a language model: the system and the prompt in, its text out (JSON is asked for). Undefined
 *  or a throw is no answer */
export type Write = (system: string, prompt: string) => Promise<string | undefined>;

export interface ReadOptions {
  decide?: Decider;
  /** writes the reply, and reads what the decision model isn't sure of */
  write?: Write;
  /** what a hosted service knows of the account, for a question about what is left to pay */
  credits?: CreditFacts;
  replyLang?: Lang;
  signal?: AbortSignal;
}

export interface MessageRead extends MessageRoute {
  /** decider: the decision model was sure of the kind; model: it was not, and the model read it; fallback: nothing could */
  by: 'decider' | 'model' | 'fallback';
  ms: number;
}

/** what the user is told when the kind was sure but no reply could be written */
const noReply = (l?: Lang) => (l === 'zh' ? '这会儿没能写出回答，稍后再问一次吧。' : "I couldn't write an answer just now. Please ask again in a moment.");

/**
 * What a message is, read the fast way: the decision model (~0.1 s, no text written) first. A change or a go-ahead it
 * is sure of needs nothing more; a question or a both it is sure of needs only its reply written, by one short answer
 * from the model. What it isn't sure of (or with no decision model), the model reads and replies to at once. When
 * neither answers, the message is a change: an instruction is never lost. `waiting`: the film waits for the user (at
 * its storyboard or its first page), the only time a go-ahead is one of the kinds. `facts` are asked only when the model
 * is (working them out can take a moment).
 */
export async function readMessage(text: string, waiting: boolean, facts: () => FilmFacts | Promise<FilmFacts>, o: ReadOptions): Promise<MessageRead> {
  const t0 = Date.now(), said = text.trim();
  const out = (r: MessageRoute, by: MessageRead['by']): MessageRead => ({ ...r, by, ms: Date.now() - t0 });
  const kinds: Record<string, string> = waiting ? MESSAGE_KINDS : Object.fromEntries(Object.entries(MESSAGE_KINDS).filter(([k]) => k !== 'go'));
  const sure = await choose(o.decide, { message: said, filmWaitingForTheUser: waiting }, MESSAGE_QUESTION, kinds, o.signal).catch(failed(o));
  if (sure && sure.p >= MESSAGE_SURE) {
    const kind = sure.choice as MessageKind;
    if (kind === 'change' || kind === 'go') return out({ kind }, 'decider');
    // the kind is decided: the model only writes the reply
    const reply = text_((await ask(o, routeAsk(said, await facts(), o.credits, o.replyLang, kind)))?.reply);
    if (kind === 'both') return out(reply ? { kind, reply } : { kind: 'change' }, 'decider');
    return out({ kind: 'question', reply: reply ?? noReply(o.replyLang) }, 'decider');
  }
  const a = await ask(o, routeAsk(said, await facts(), o.credits, o.replyLang));
  const reply = text_(a?.reply);
  // only telling the film to go on (「继续」 while it waits): a go-ahead, with nothing to change
  if (a?.kind === 'go' && waiting) return out({ kind: 'go' }, 'model');
  // a question with no answer is no use to the user: read as a change, as an unreadable message is
  if ((a?.kind === 'question' || a?.kind === 'both') && reply) return out({ kind: a.kind, reply }, 'model');
  return out({ kind: 'change' }, a ? 'model' : 'fallback');
}

/** a stop goes on up; any other failure is no answer */
const failed = (o: ReadOptions) => (e: unknown) => {
  if (o.signal?.aborted || (e as Error)?.name === 'AbortError') throw e;
  return undefined;
};
const text_ = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** the model's answer as JSON: the first object in its text; undefined when there is none */
async function ask(o: ReadOptions, prompt: string): Promise<{ kind?: unknown; reply?: unknown } | undefined> {
  if (!o.write) return undefined;
  const t = await o.write(routeSystem, prompt).catch(failed(o));
  const json = t && /\{[\s\S]*\}/.exec(t)?.[0];
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' ? (v as { kind?: unknown; reply?: unknown }) : undefined;
  } catch { return undefined; }
}
