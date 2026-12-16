export interface DecisionPredicateCriteria {
  readonly yes: string;
  readonly no: string;
}

/**
 * Protocol-neutral typed predicate question shared across `@cahciua/prompts`
 * XML templates, `@cahciua/llm` wire clients (`decisions` and `systemone`),
 * and `@cahciua/core` evaluators (Probe v2 and outbound send guard).
 */
export interface DecisionQuestion {
  readonly type: 'predicate';
  readonly name: string;
  readonly instructions: string;
  readonly criteria?: DecisionPredicateCriteria;
}

export type DecisionAnswer =
  | {
    readonly type: 'predicate';
    readonly name: string;
    readonly probability: number;
  }
  | {
    readonly type: 'refusal';
    readonly name: string;
    readonly reason?: string;
  };
