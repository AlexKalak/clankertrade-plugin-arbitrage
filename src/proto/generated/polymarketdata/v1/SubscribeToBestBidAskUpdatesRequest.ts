// Original file: proto/polymarket_data.proto

import type { OutcomeSide as _polymarketdata_v1_OutcomeSide, OutcomeSide__Output as _polymarketdata_v1_OutcomeSide__Output } from '../../polymarketdata/v1/OutcomeSide';

export interface SubscribeToBestBidAskUpdatesRequest {
  'conditionId'?: (string);
  'outcome'?: (_polymarketdata_v1_OutcomeSide);
}

export interface SubscribeToBestBidAskUpdatesRequest__Output {
  'conditionId': (string);
  'outcome': (_polymarketdata_v1_OutcomeSide__Output);
}
