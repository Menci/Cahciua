export interface DecisionChoiceOption {
  readonly value: string;
  readonly description: string;
}

export interface DecisionScoreLevel {
  readonly label: string;
  readonly description: string;
}

export interface DecisionPredicateCriteria {
  readonly yes: string;
  readonly no: string;
}

/**
 * Protocol-neutral typed decision question shared across `@cahciua/prompts`
 * XML templates, `@cahciua/llm` wire clients (`decisions` and `systemone`),
 * and `@cahciua/core` evaluators (Probe v2 and outbound send guard).
 */
export type DecisionQuestion =
  | {
    readonly type: 'predicate';
    readonly name: string;
    readonly instructions: string;
    readonly criteria?: DecisionPredicateCriteria;
  }
  | {
    readonly type: 'choice';
    readonly name: string;
    readonly instructions: string;
    readonly choices: readonly DecisionChoiceOption[];
  }
  | {
    readonly type: 'score';
    readonly name: string;
    readonly instructions: string;
    readonly levels: readonly DecisionScoreLevel[];
  };

export interface DecisionScoreProbability {
  readonly value: number;
  readonly label: string;
  readonly probability: number;
}

export type DecisionAnswer =
  | {
    readonly type: 'predicate';
    readonly name: string;
    readonly probability: number;
  }
  | {
    readonly type: 'choice';
    readonly name: string;
    readonly choice: string;
    readonly confidence: number | null;
    readonly probabilities: Readonly<Record<string, number>>;
  }
  | {
    readonly type: 'score';
    readonly name: string;
    readonly score: number;
    readonly confidence: number | null;
    readonly probabilities: readonly DecisionScoreProbability[];
  }
  | {
    readonly type: 'refusal';
    readonly name: string;
    readonly reason?: string;
  };
