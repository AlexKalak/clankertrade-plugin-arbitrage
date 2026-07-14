// Original file: proto/kalshi_data.proto

import type { OutcomeSide as _kalshidata_v1_OutcomeSide, OutcomeSide__Output as _kalshidata_v1_OutcomeSide__Output } from '../../kalshidata/v1/OutcomeSide';
import type { PriceLevel as _kalshidata_v1_PriceLevel, PriceLevel__Output as _kalshidata_v1_PriceLevel__Output } from '../../kalshidata/v1/PriceLevel';

export interface BestBidAskUpdate {
  'marketTicker'?: (string);
  'outcome'?: (_kalshidata_v1_OutcomeSide);
  'bestBid'?: (_kalshidata_v1_PriceLevel | null);
  'bestAsk'?: (_kalshidata_v1_PriceLevel | null);
  'changedAt'?: (string);
  'sourceTimestamp'?: (string);
}

export interface BestBidAskUpdate__Output {
  'marketTicker': (string);
  'outcome': (_kalshidata_v1_OutcomeSide__Output);
  'bestBid': (_kalshidata_v1_PriceLevel__Output | null);
  'bestAsk': (_kalshidata_v1_PriceLevel__Output | null);
  'changedAt': (string);
  'sourceTimestamp': (string);
}
