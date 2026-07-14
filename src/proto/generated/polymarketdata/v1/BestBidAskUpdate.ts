// Original file: proto/polymarket_data.proto

import type { OutcomeSide as _polymarketdata_v1_OutcomeSide, OutcomeSide__Output as _polymarketdata_v1_OutcomeSide__Output } from '../../polymarketdata/v1/OutcomeSide';
import type { PriceLevel as _polymarketdata_v1_PriceLevel, PriceLevel__Output as _polymarketdata_v1_PriceLevel__Output } from '../../polymarketdata/v1/PriceLevel';

export interface BestBidAskUpdate {
  'tokenId'?: (string);
  'conditionId'?: (string);
  'marketId'?: (string);
  'outcome'?: (_polymarketdata_v1_OutcomeSide);
  'bestBid'?: (_polymarketdata_v1_PriceLevel | null);
  'bestAsk'?: (_polymarketdata_v1_PriceLevel | null);
  'changedAt'?: (string);
  'sourceTimestamp'?: (string);
}

export interface BestBidAskUpdate__Output {
  'tokenId': (string);
  'conditionId': (string);
  'marketId': (string);
  'outcome': (_polymarketdata_v1_OutcomeSide__Output);
  'bestBid': (_polymarketdata_v1_PriceLevel__Output | null);
  'bestAsk': (_polymarketdata_v1_PriceLevel__Output | null);
  'changedAt': (string);
  'sourceTimestamp': (string);
}
