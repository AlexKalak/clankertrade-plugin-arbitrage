// Original file: proto/kalshi_data.proto

import type * as grpc from '@grpc/grpc-js'
import type { MethodDefinition } from '@grpc/proto-loader'
import type { BestBidAskUpdate as _kalshidata_v1_BestBidAskUpdate, BestBidAskUpdate__Output as _kalshidata_v1_BestBidAskUpdate__Output } from '../../kalshidata/v1/BestBidAskUpdate';
import type { GetOrderBookRequest as _kalshidata_v1_GetOrderBookRequest, GetOrderBookRequest__Output as _kalshidata_v1_GetOrderBookRequest__Output } from '../../kalshidata/v1/GetOrderBookRequest';
import type { OrderBook as _kalshidata_v1_OrderBook, OrderBook__Output as _kalshidata_v1_OrderBook__Output } from '../../kalshidata/v1/OrderBook';
import type { SubscribeToBestBidAskUpdatesRequest as _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, SubscribeToBestBidAskUpdatesRequest__Output as _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest__Output } from '../../kalshidata/v1/SubscribeToBestBidAskUpdatesRequest';
import type { SubscribeToOrderBookRequest as _kalshidata_v1_SubscribeToOrderBookRequest, SubscribeToOrderBookRequest__Output as _kalshidata_v1_SubscribeToOrderBookRequest__Output } from '../../kalshidata/v1/SubscribeToOrderBookRequest';

export interface KalshiDataServiceClient extends grpc.Client {
  GetOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _kalshidata_v1_GetOrderBookRequest, callback: grpc.requestCallback<_kalshidata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  
  SubscribeToBestBidAskUpdates(argument: _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_BestBidAskUpdate__Output>;
  SubscribeToBestBidAskUpdates(argument: _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdates(argument: _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdates(argument: _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_BestBidAskUpdate__Output>;
  
  SubscribeToOrderBook(argument: _kalshidata_v1_SubscribeToOrderBookRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_OrderBook__Output>;
  SubscribeToOrderBook(argument: _kalshidata_v1_SubscribeToOrderBookRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_OrderBook__Output>;
  subscribeToOrderBook(argument: _kalshidata_v1_SubscribeToOrderBookRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_OrderBook__Output>;
  subscribeToOrderBook(argument: _kalshidata_v1_SubscribeToOrderBookRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_kalshidata_v1_OrderBook__Output>;
  
}

export interface KalshiDataServiceHandlers extends grpc.UntypedServiceImplementation {
  GetOrderBook: grpc.handleUnaryCall<_kalshidata_v1_GetOrderBookRequest__Output, _kalshidata_v1_OrderBook>;
  
  SubscribeToBestBidAskUpdates: grpc.handleServerStreamingCall<_kalshidata_v1_SubscribeToBestBidAskUpdatesRequest__Output, _kalshidata_v1_BestBidAskUpdate>;
  
  SubscribeToOrderBook: grpc.handleServerStreamingCall<_kalshidata_v1_SubscribeToOrderBookRequest__Output, _kalshidata_v1_OrderBook>;
  
}

export interface KalshiDataServiceDefinition extends grpc.ServiceDefinition {
  GetOrderBook: MethodDefinition<_kalshidata_v1_GetOrderBookRequest, _kalshidata_v1_OrderBook, _kalshidata_v1_GetOrderBookRequest__Output, _kalshidata_v1_OrderBook__Output>
  SubscribeToBestBidAskUpdates: MethodDefinition<_kalshidata_v1_SubscribeToBestBidAskUpdatesRequest, _kalshidata_v1_BestBidAskUpdate, _kalshidata_v1_SubscribeToBestBidAskUpdatesRequest__Output, _kalshidata_v1_BestBidAskUpdate__Output>
  SubscribeToOrderBook: MethodDefinition<_kalshidata_v1_SubscribeToOrderBookRequest, _kalshidata_v1_OrderBook, _kalshidata_v1_SubscribeToOrderBookRequest__Output, _kalshidata_v1_OrderBook__Output>
}
