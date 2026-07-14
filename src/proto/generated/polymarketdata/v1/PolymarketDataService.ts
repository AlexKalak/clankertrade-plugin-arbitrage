// Original file: proto/polymarket_data.proto

import type * as grpc from '@grpc/grpc-js'
import type { MethodDefinition } from '@grpc/proto-loader'
import type { BestBidAskUpdate as _polymarketdata_v1_BestBidAskUpdate, BestBidAskUpdate__Output as _polymarketdata_v1_BestBidAskUpdate__Output } from '../../polymarketdata/v1/BestBidAskUpdate';
import type { GetOrderBookByTokenIdRequest as _polymarketdata_v1_GetOrderBookByTokenIdRequest, GetOrderBookByTokenIdRequest__Output as _polymarketdata_v1_GetOrderBookByTokenIdRequest__Output } from '../../polymarketdata/v1/GetOrderBookByTokenIdRequest';
import type { GetOrderBookRequest as _polymarketdata_v1_GetOrderBookRequest, GetOrderBookRequest__Output as _polymarketdata_v1_GetOrderBookRequest__Output } from '../../polymarketdata/v1/GetOrderBookRequest';
import type { OrderBook as _polymarketdata_v1_OrderBook, OrderBook__Output as _polymarketdata_v1_OrderBook__Output } from '../../polymarketdata/v1/OrderBook';
import type { SubscribeToBestBidAskUpdatesByTokenIdRequest as _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, SubscribeToBestBidAskUpdatesByTokenIdRequest__Output as _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest__Output } from '../../polymarketdata/v1/SubscribeToBestBidAskUpdatesByTokenIdRequest';
import type { SubscribeToBestBidAskUpdatesRequest as _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, SubscribeToBestBidAskUpdatesRequest__Output as _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest__Output } from '../../polymarketdata/v1/SubscribeToBestBidAskUpdatesRequest';
import type { SubscribeToOrderBookByTokenIdRequest as _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, SubscribeToOrderBookByTokenIdRequest__Output as _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest__Output } from '../../polymarketdata/v1/SubscribeToOrderBookByTokenIdRequest';
import type { SubscribeToOrderBookRequest as _polymarketdata_v1_SubscribeToOrderBookRequest, SubscribeToOrderBookRequest__Output as _polymarketdata_v1_SubscribeToOrderBookRequest__Output } from '../../polymarketdata/v1/SubscribeToOrderBookRequest';

export interface PolymarketDataServiceClient extends grpc.Client {
  GetOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBook(argument: _polymarketdata_v1_GetOrderBookRequest, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  
  GetOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  GetOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, metadata: grpc.Metadata, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, metadata: grpc.Metadata, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, options: grpc.CallOptions, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  getOrderBookByTokenId(argument: _polymarketdata_v1_GetOrderBookByTokenIdRequest, callback: grpc.requestCallback<_polymarketdata_v1_OrderBook__Output>): grpc.ClientUnaryCall;
  
  SubscribeToBestBidAskUpdates(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  SubscribeToBestBidAskUpdates(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdates(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdates(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  
  SubscribeToBestBidAskUpdatesByTokenId(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  SubscribeToBestBidAskUpdatesByTokenId(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdatesByTokenId(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  subscribeToBestBidAskUpdatesByTokenId(argument: _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_BestBidAskUpdate__Output>;
  
  SubscribeToOrderBook(argument: _polymarketdata_v1_SubscribeToOrderBookRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  SubscribeToOrderBook(argument: _polymarketdata_v1_SubscribeToOrderBookRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  subscribeToOrderBook(argument: _polymarketdata_v1_SubscribeToOrderBookRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  subscribeToOrderBook(argument: _polymarketdata_v1_SubscribeToOrderBookRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  
  SubscribeToOrderBookByTokenId(argument: _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  SubscribeToOrderBookByTokenId(argument: _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  subscribeToOrderBookByTokenId(argument: _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, metadata: grpc.Metadata, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  subscribeToOrderBookByTokenId(argument: _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, options?: grpc.CallOptions): grpc.ClientReadableStream<_polymarketdata_v1_OrderBook__Output>;
  
}

export interface PolymarketDataServiceHandlers extends grpc.UntypedServiceImplementation {
  GetOrderBook: grpc.handleUnaryCall<_polymarketdata_v1_GetOrderBookRequest__Output, _polymarketdata_v1_OrderBook>;
  
  GetOrderBookByTokenId: grpc.handleUnaryCall<_polymarketdata_v1_GetOrderBookByTokenIdRequest__Output, _polymarketdata_v1_OrderBook>;
  
  SubscribeToBestBidAskUpdates: grpc.handleServerStreamingCall<_polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest__Output, _polymarketdata_v1_BestBidAskUpdate>;
  
  SubscribeToBestBidAskUpdatesByTokenId: grpc.handleServerStreamingCall<_polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest__Output, _polymarketdata_v1_BestBidAskUpdate>;
  
  SubscribeToOrderBook: grpc.handleServerStreamingCall<_polymarketdata_v1_SubscribeToOrderBookRequest__Output, _polymarketdata_v1_OrderBook>;
  
  SubscribeToOrderBookByTokenId: grpc.handleServerStreamingCall<_polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest__Output, _polymarketdata_v1_OrderBook>;
  
}

export interface PolymarketDataServiceDefinition extends grpc.ServiceDefinition {
  GetOrderBook: MethodDefinition<_polymarketdata_v1_GetOrderBookRequest, _polymarketdata_v1_OrderBook, _polymarketdata_v1_GetOrderBookRequest__Output, _polymarketdata_v1_OrderBook__Output>
  GetOrderBookByTokenId: MethodDefinition<_polymarketdata_v1_GetOrderBookByTokenIdRequest, _polymarketdata_v1_OrderBook, _polymarketdata_v1_GetOrderBookByTokenIdRequest__Output, _polymarketdata_v1_OrderBook__Output>
  SubscribeToBestBidAskUpdates: MethodDefinition<_polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest, _polymarketdata_v1_BestBidAskUpdate, _polymarketdata_v1_SubscribeToBestBidAskUpdatesRequest__Output, _polymarketdata_v1_BestBidAskUpdate__Output>
  SubscribeToBestBidAskUpdatesByTokenId: MethodDefinition<_polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest, _polymarketdata_v1_BestBidAskUpdate, _polymarketdata_v1_SubscribeToBestBidAskUpdatesByTokenIdRequest__Output, _polymarketdata_v1_BestBidAskUpdate__Output>
  SubscribeToOrderBook: MethodDefinition<_polymarketdata_v1_SubscribeToOrderBookRequest, _polymarketdata_v1_OrderBook, _polymarketdata_v1_SubscribeToOrderBookRequest__Output, _polymarketdata_v1_OrderBook__Output>
  SubscribeToOrderBookByTokenId: MethodDefinition<_polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest, _polymarketdata_v1_OrderBook, _polymarketdata_v1_SubscribeToOrderBookByTokenIdRequest__Output, _polymarketdata_v1_OrderBook__Output>
}
