// Original file: proto/polymarket_data.proto

export const OutcomeSide = {
  OUTCOME_SIDE_UNSPECIFIED: 'OUTCOME_SIDE_UNSPECIFIED',
  OUTCOME_SIDE_YES: 'OUTCOME_SIDE_YES',
  OUTCOME_SIDE_NO: 'OUTCOME_SIDE_NO',
} as const;

export type OutcomeSide =
  | 'OUTCOME_SIDE_UNSPECIFIED'
  | 0
  | 'OUTCOME_SIDE_YES'
  | 1
  | 'OUTCOME_SIDE_NO'
  | 2

export type OutcomeSide__Output = typeof OutcomeSide[keyof typeof OutcomeSide]
