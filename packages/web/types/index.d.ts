// Type surface for @posrouter/web (browser A-side client).

export type LaneState = "idle" | "connected" | "reconnecting" | "failed";

export interface POSRouterClientOptions {
  /** Origin-relative base where the bridge router is mounted. Default "/api". */
  baseUrl?: string;
  /** Open the SSE result stream on construction (skipped if no EventSource). Default true. */
  autoStream?: boolean;
  /** Override fetch (tests / SSR). */
  fetch?: typeof fetch;
  /** Override EventSource (tests / SSR / older webviews). */
  EventSource?: typeof EventSource;
  /** Supply the session id instead of letting the client mint one (advanced). */
  sessionId?: string;
}

export interface ConnectRequest {
  terminalId: string;
  merchantId: string;
  subMerchantId?: string | null;
}

export interface PayRequest {
  orderId: string;
  /** Integer minor units (cents). */
  amount: number;
  currency?: string;
  remark?: string;
  method?: string;
  attemptId?: string;
  metadata?: Record<string, unknown>;
}

export interface VoidRequest {
  orderId: string;
  attemptId?: string;
}

export interface RefundRequest {
  orderId: string;
  /** Integer minor units (cents). */
  amount: number;
  currency?: string;
  attemptId?: string;
}

export interface ConnectResult {
  ok: true;
  subjectPrefix: string;
  resultSubject: string;
}

export interface SendResult {
  ok: true;
  subject: string;
  payload: Record<string, unknown>;
  attemptId: string;
}

export interface BridgeConfig {
  defaults: {
    terminalId: string;
    merchantId: string;
    currency: string;
    acquirerCode: string;
    participantCode: string;
  };
  keyConfigured: boolean;
  natsState: string;
}

/** Parsed PaymentResult coming back from the terminal (shape defined by the wire). */
export interface PaymentResult {
  status?: string;
  orderId?: string;
  attemptId?: string;
  /** Present instead of the parsed fields when the wire payload wasn't valid JSON. */
  raw?: string;
  [k: string]: unknown;
}

export type POSRouterEvent =
  | "state"
  | "result"
  | "raw"
  | "natserror"
  | "open"
  | "error";

export class POSRouterClientError extends Error {
  constructor(code: string, message: string);
  code: string;
}

export class POSRouterClient {
  constructor(opts?: POSRouterClientOptions);

  readonly state: LaneState;
  readonly lane: ConnectRequest | null;
  /** Normalized base URL the client posts to. */
  readonly baseUrl: string;
  /** The session id sent on every request (query on the stream, header on POSTs). */
  readonly sessionId: string;

  on(event: "state", fn: (state: LaneState) => void): () => void;
  on(event: "result", fn: (result: PaymentResult) => void): () => void;
  on(event: "raw", fn: (raw: { subject: string; data: string }) => void): () => void;
  on(event: "natserror", fn: (err: { detail: unknown }) => void): () => void;
  on(event: "open" | "error", fn: (ev: unknown) => void): () => void;

  off(event: "state", fn: (state: LaneState) => void): void;
  off(event: "result", fn: (result: PaymentResult) => void): void;
  off(event: "raw", fn: (raw: { subject: string; data: string }) => void): void;
  off(event: "natserror", fn: (err: { detail: unknown }) => void): void;
  off(event: "open" | "error", fn: (ev: unknown) => void): void;

  openStream(): void;
  closeStream(): void;

  config(): Promise<BridgeConfig>;
  connect(req: ConnectRequest): Promise<ConnectResult>;
  pay(req: PayRequest): Promise<SendResult>;
  void(req: VoidRequest): Promise<SendResult>;
  refund(req: RefundRequest): Promise<SendResult>;
  disconnect(): Promise<{ ok: true }>;
  destroy(): void;
}

export default POSRouterClient;
