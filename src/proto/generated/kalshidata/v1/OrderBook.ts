// Original file: proto/kalshi_data.proto

import type { OutcomeSide as _kalshidata_v1_OutcomeSide, OutcomeSide__Output as _kalshidata_v1_OutcomeSide__Output } from '../../kalshidata/v1/OutcomeSide';
import type { PriceLevel as _kalshidata_v1_PriceLevel, PriceLevel__Output as _kalshidata_v1_PriceLevel__Output } from '../../kalshidata/v1/PriceLevel';

export interface OrderBook {
  'marketTicker'?: (string);
  'outcome'?: (_kalshidata_v1_OutcomeSide);
  'lastUpdatedAt'?: (string);
  'bids'?: (_kalshidata_v1_PriceLevel)[];
  'asks'?: (_kalshidata_v1_PriceLevel)[];
  'sourceTimestamp'?: (string);
}

export interface OrderBook__Output {
  'marketTicker': (string);
  'outcome': (_kalshidata_v1_OutcomeSide__Output);
  'lastUpdatedAt': (string);
  'bids': (_kalshidata_v1_PriceLevel__Output)[];
  'asks': (_kalshidata_v1_PriceLevel__Output)[];
  'sourceTimestamp': (string);
}
