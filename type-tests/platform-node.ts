// Scoped Node conformance check (tsconfig.platform-node.json, types:
// ["node"], no stub "paths"). The authoritative Node types must be
// assignable to endGO's structural seams; if a seam drifts from the real
// platform surface, this program stops compiling. Seam members are
// function-typed properties, so these assignments check parameters
// contravariantly (no method bivariance, no any). This file is type-only
// evidence: it is never emitted or shipped.
import * as dgram from 'node:dgram';
import * as fsPromises from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Socket as DgramSocket } from 'node:dgram';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Server as NetServer, Socket as NetSocket } from 'node:net';

import { serveNode } from '../src/adapters/node.js';
import type {
  FsPromisesLike,
  NodeDgramModuleLike,
  NodeDgramSocketLike,
  NodeHttpModuleLike,
  NodeHttpServer,
  NodeIncomingMessage,
  NodeNetModuleLike,
  NodeNetServerLike,
  NodeNetSocketLike,
  NodeServerResponse,
} from '../src/platform/seams.js';

type AssertAssignable<From, To> = From extends To ? true : never;

// fs/promises module -> filesystem seam (append-log backing).
const fsModule: FsPromisesLike = fsPromises;
const fsModuleCheck: AssertAssignable<typeof fsPromises, FsPromisesLike> = true;

// http module -> HTTP seam (Node adapter), plus the individual shapes the
// adapter converts between.
const httpModule: NodeHttpModuleLike = http;
const httpModuleCheck: AssertAssignable<typeof http, NodeHttpModuleLike> = true;
const incomingCheck: AssertAssignable<IncomingMessage, NodeIncomingMessage> = true;
const responseCheck: AssertAssignable<ServerResponse, NodeServerResponse> = true;
const serverCheck: AssertAssignable<Server, NodeHttpServer> = true;

// net/dgram modules -> connection seams (endgo/connections Node host).
const netModule: NodeNetModuleLike = net;
const netModuleCheck: AssertAssignable<typeof net, NodeNetModuleLike> = true;
const netServerCheck: AssertAssignable<NetServer, NodeNetServerLike> = true;
const netSocketCheck: AssertAssignable<NetSocket, NodeNetSocketLike> = true;
const dgramModule: NodeDgramModuleLike = dgram;
const dgramModuleCheck: AssertAssignable<typeof dgram, NodeDgramModuleLike> = true;
const dgramSocketCheck: AssertAssignable<DgramSocket, NodeDgramSocketLike> = true;

export {
  dgramModule,
  dgramModuleCheck,
  dgramSocketCheck,
  fsModule,
  netModule,
  netModuleCheck,
  netServerCheck,
  netSocketCheck,
  fsModuleCheck,
  httpModule,
  httpModuleCheck,
  incomingCheck,
  responseCheck,
  serverCheck,
  serveNode,
};
