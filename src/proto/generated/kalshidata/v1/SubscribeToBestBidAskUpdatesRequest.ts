// Original file: proto/kalshi_data.proto

import type { OutcomeSide as _kalshidata_v1_OutcomeSide, OutcomeSide__Output as _kalshidata_v1_OutcomeSide__Output } from '../../kalshidata/v1/OutcomeSide';

export interface SubscribeToBestBidAskUpdatesRequest {
  'marketTicker'?: (string);
  'outcome'?: (_kalshidata_v1_OutcomeSide);
}

export interface SubscribeToBestBidAskUpdatesRequest__Output {
  'marketTicker': (string);
  'outcome': (_kalshidata_v1_OutcomeSide__Output);
}
