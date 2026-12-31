// 質問の本文・実行先の要求ID・返信先は実行中だけ保持する。親には使い切りのIDを渡す。
import { randomUUID } from "node:crypto";
import { z } from "zod";

const text = z.string().min(1).max(4000).refine(s => s.trim().length > 0);
const questions = z.array(z.object({
  question: text, header: z.string().max(256).optional(),
  options: z.array(z.object({ label: text, description: z.string().max(2000).optional() })).max(20).nullish(),
  multiSelect: z.boolean().default(false), allowOther: z.boolean().default(true),
  isSecret: z.literal(false).optional(),
})).min(1).max(8);

export class Questions {
  #pending = new Map();
  get first() { return this.#pending.values().next().value?.input; }

  add({ key, items, respond }) {
    if (this.#pending.size >= 4 || this.#pending.has(key) || typeof respond !== "function"
      || !(Number.isSafeInteger(key) || (typeof key === "string" && key.length))) return false;
    const parsed = questions.safeParse(items);
    if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 10000) return false;
    const input = { requestId: randomUUID(), questions: parsed.data };
    this.#pending.set(key, { input, respond });
    return true;
  }
  withdraw(key) { this.#pending.delete(key); }
  clear() { this.#pending.clear(); }

  answer(requestId, { answers, decline = false }) {
    const [key, pending] = this.#pending.entries().next().value || [];
    if (!pending || pending.input.requestId !== requestId) throw new Error("この質問は回答待ちではありません");
    const items = pending.input.questions;
    if (decline ? answers !== undefined : !Array.isArray(answers) || answers.length !== items.length)
      throw new Error("質問ごとに回答を順番に指定するか、回答を省略しdecline:trueを指定してください");
    const values = decline ? null : items.map(({ options, multiSelect, allowOther }, i) => {
      const value = answers[i], list = Array.isArray(value) ? value : [value];
      if (!list.length || list.length > (multiSelect ? 20 : 1) || list.some(s => typeof s !== "string" || !s.trim() || s.length > 4000))
        throw new Error(`質問${i + 1}の回答が空か、長さまたは個数が不正です`);
      if (new Set(list).size !== list.length || (!allowOther && options?.length && list.some(s => !options.some(o => o.label === s))))
        throw new Error(`質問${i + 1}の選択肢が重複しているか、一覧にありません`);
      return list;
    });
    this.#pending.delete(key);
    pending.respond(values);
  }
}
