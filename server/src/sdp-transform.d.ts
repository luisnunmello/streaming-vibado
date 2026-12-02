// Minimal type declarations for `sdp-transform` (the package ships no types).
// Only the shapes this project reads and writes are covered.
declare module 'sdp-transform' {
  export interface SessionDescription {
    version?: number;
    origin?: {
      username: string;
      sessionId: string | number;
      sessionVersion: number;
      netType: string;
      ipVer: number;
      address: string;
    };
    name?: string;
    timing?: { start: number; stop: number };
    groups?: { type: string; mids: string }[];
    msidSemantic?: { semantic: string; token: string };
    iceUfrag?: string;
    icePwd?: string;
    iceOptions?: string;
    fingerprint?: { type: string; hash: string };
    setup?: string;
    connection?: { version: number; ip: string };
    candidates?: Candidate[];
    media: MediaDescription[];
  }

  export interface Candidate {
    foundation: string;
    component: number;
    transport: string;
    priority: number;
    ip: string;
    port: number;
    type: string;
    raddr?: string;
    rport?: number;
    tcptype?: string;
    generation?: number;
    'network-id'?: number;
    'network-cost'?: number;
  }

  export interface MediaDescription {
    type: string;
    port: number;
    protocol: string;
    payloads?: string | number;
    mid?: string | number;
    direction?: string;
    rtcpMux?: string | boolean;
    connection?: { version: number; ip: string };
    rtp?: { payload: number; codec: string; rate: number; encoding?: number }[];
    fmtp?: { payload: number; config: string }[];
    rtcpFb?: { payload: number | '*'; type: string; subtype?: string }[];
    ext?: { value: number; direction?: string; uri: string; config?: string }[];
    ssrcs?: { id: number; attribute: string; value?: string }[];
    ssrcGroups?: { semantics: string; ssrcs: string }[];
    msid?: { id: string; appdata?: string }[];
    fingerprint?: { type: string; hash: string };
    iceUfrag?: string;
    icePwd?: string;
    setup?: string;
  }

  export function parse(sdp: string): SessionDescription;
  export function write(desc: SessionDescription): string;
}
