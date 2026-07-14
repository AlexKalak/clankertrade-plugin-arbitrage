import type * as grpc from '@grpc/grpc-js';
import type { EnumTypeDefinition, MessageTypeDefinition } from '@grpc/proto-loader';

import type { KalshiDataServiceClient as _kalshidata_v1_KalshiDataServiceClient, KalshiDataServiceDefinition as _kalshidata_v1_KalshiDataServiceDefinition } from './kalshidata/v1/KalshiDataService';

type SubtypeConstructor<Constructor extends new (...args: any) => any, Subtype> = {
  new(...args: ConstructorParameters<Constructor>): Subtype;
};

export interface ProtoGrpcType {
  kalshidata: {
    v1: {
      BestBidAskUpdate: MessageTypeDefinition
      GetOrderBookRequest: MessageTypeDefinition
      KalshiDataService: SubtypeConstructor<typeof grpc.Client, _kalshidata_v1_KalshiDataServiceClient> & { service: _kalshidata_v1_KalshiDataServiceDefinition }
      OrderBook: MessageTypeDefinition
      OutcomeSide: EnumTypeDefinition
      PriceLevel: MessageTypeDefinition
      SubscribeToBestBidAskUpdatesRequest: MessageTypeDefinition
      SubscribeToOrderBookRequest: MessageTypeDefinition
    }
  }
}

