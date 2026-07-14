import type * as grpc from '@grpc/grpc-js';
import type { EnumTypeDefinition, MessageTypeDefinition } from '@grpc/proto-loader';

import type { PolymarketDataServiceClient as _polymarketdata_v1_PolymarketDataServiceClient, PolymarketDataServiceDefinition as _polymarketdata_v1_PolymarketDataServiceDefinition } from './polymarketdata/v1/PolymarketDataService';

type SubtypeConstructor<Constructor extends new (...args: any) => any, Subtype> = {
  new(...args: ConstructorParameters<Constructor>): Subtype;
};

export interface ProtoGrpcType {
  polymarketdata: {
    v1: {
      BestBidAskUpdate: MessageTypeDefinition
      GetOrderBookByTokenIdRequest: MessageTypeDefinition
      GetOrderBookRequest: MessageTypeDefinition
      OrderBook: MessageTypeDefinition
      OutcomeSide: EnumTypeDefinition
      PolymarketDataService: SubtypeConstructor<typeof grpc.Client, _polymarketdata_v1_PolymarketDataServiceClient> & { service: _polymarketdata_v1_PolymarketDataServiceDefinition }
      PriceLevel: MessageTypeDefinition
      SubscribeToBestBidAskUpdatesByTokenIdRequest: MessageTypeDefinition
      SubscribeToBestBidAskUpdatesRequest: MessageTypeDefinition
      SubscribeToOrderBookByTokenIdRequest: MessageTypeDefinition
      SubscribeToOrderBookRequest: MessageTypeDefinition
    }
  }
}

