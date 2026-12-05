import {
  createMediaE2eeWorkerController,
  type MediaWorkerInboundMessage,
  type RtcTransformEventLike,
} from './mediaE2eeWorkerCore';

interface WorkerScopeLike {
  postMessage(message: unknown): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

const workerScope = self as unknown as WorkerScopeLike;

const controller = createMediaE2eeWorkerController({
  postMessage: (message) => {
    workerScope.postMessage(message);
  },
});

workerScope.addEventListener('message', (event) => {
  const messageEvent = event as MessageEvent<MediaWorkerInboundMessage>;
  if (!messageEvent?.data || typeof messageEvent.data !== 'object') return;
  void controller.handleMessage(messageEvent.data);
});

workerScope.addEventListener('rtctransform', (event) => {
  const transformEvent = event as unknown as RtcTransformEventLike;
  if (!transformEvent?.transformer) return;
  controller.handleRtcTransform(transformEvent);
});
