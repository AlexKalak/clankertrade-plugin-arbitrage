// Original file: proto/polymarket_data.proto

import type { OutcomeSide as _polymarketdata_v1_OutcomeSide, OutcomeSide__Output as _polymarketdata_v1_OutcomeSide__Output } from '../../polymarketdata/v1/OutcomeSide';
import type { PriceLevel as _polymarketdata_v1_PriceLevel, PriceLevel__Output as _polymarketdata_v1_PriceLevel__Output } from '../../polymarketdata/v1/PriceLevel';

export interface OrderBook {
  'tokenId'?: (string);
  'conditionId'?: (string);
  'marketId'?: (string);
  'outcome'?: (_polymarketdata_v1_OutcomeSide);
  'lastUpdatedAt'?: (string);
  'bids'?: (_polymarketdata_v1_PriceLevel)[];
  'asks'?: (_polymarketdata_v1_PriceLevel)[];
  'sourceTimestamp'?: (string);
}

export interface OrderBook__Output {
  'tokenId': (string);
  'conditionId': (string);
  'marketId': (string);
  'outcome': (_polymarketdata_v1_OutcomeSide__Output);
  'lastUpdatedAt': (string);
  'bids': (_polymarketdata_v1_PriceLevel__Output)[];
  'asks': (_polymarketdata_v1_PriceLevel__Output)[];
  'sourceTimestamp': (string);
}
