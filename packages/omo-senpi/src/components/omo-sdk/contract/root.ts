import type { ThreadPublicInput } from "../../thread/contracts/aliases"
import type { Static, TSchema } from "typebox"

import type { CallOptions } from "./call-options"
import type { ForeignMembers } from "../fap/types"
import type { CallSpec, StreamResult } from "./call-spec"
import type { ROOT_CALLS } from "./calls"
import type { OmoStream, OmoThreadAnswer, OmoValue } from "./failure"

export type { CallOptions }
type OptionsFor<Input, Key> = Key extends "threads.read" | "threads.send" | "threads.create" | "threads.handoff"
  ? CallOptions
  : "deadline_ms" extends keyof Input
    ? Omit<CallOptions, "deadline_ms">
    : CallOptions

// The root's type (first-party design 4.1, 4.2), computed from ROOT_CALLS: each dotted key is one member, its input the
// static type of its schema and its answer one of the three shapes of 4.4. Types only; slice P1b builds the object.
type Calls = typeof ROOT_CALLS
export type RootCallKey = keyof Calls & string

type Answer<Spec> =
  Spec extends CallSpec<TSchema, infer Result, "value", boolean>
    ? Promise<OmoValue<Result>>
    : Spec extends CallSpec<TSchema, infer Result, "thread", boolean>
      ? Promise<OmoThreadAnswer<Result>>
      : Spec extends CallSpec<TSchema, StreamResult<infer Event, infer Outcome>, "stream", boolean>
        ? OmoStream<Event, Outcome>
        : never

type MemberInput<S extends TSchema, K, Public> = Public extends true ? ThreadPublicInput<K, Static<S>> : Static<S>
type Member<Spec, Key, Public = true> =
  Spec extends CallSpec<infer Input, unknown, infer _Shape, false>
    ? Partial<Static<Input>> extends Static<Input>
      ? (input?: MemberInput<Input, Key, Public>) => Answer<Spec>
      : (input: MemberInput<Input, Key, Public>) => Answer<Spec>
    : Spec extends CallSpec<infer Input, unknown, infer _Shape, true>
      ? Partial<Static<Input>> extends Static<Input>
        ? (input?: MemberInput<Input, Key, Public>, options?: OptionsFor<Static<Input>, Key>) => Answer<Spec>
        : (input: MemberInput<Input, Key, Public>, options?: OptionsFor<Static<Input>, Key>) => Answer<Spec>
      : never

type Head<Key extends string> = Key extends `${infer First}.${string}` ? First : Key
type Rest<Key extends string, First extends string> = Key extends `${First}.${infer Tail}` ? Tail : never
type PublicMember<K extends RootCallKey> = (K extends keyof ForeignMembers ? ForeignMembers[K] : unknown) &
  Member<Calls[K], K>

type Tree<Prefix extends string, Keys extends string> = {
  readonly [First in Head<Keys>]: First extends Keys
    ? PublicMember<`${Prefix}${First}` & RootCallKey>
    : Tree<`${Prefix}${First}.`, Rest<Keys, First>>
}

export type OmoSdkRoot = Tree<"", RootCallKey> & {
  /** Aborts account and device requests in flight, as `createOmoSdk().close()` does today. */
  readonly close: () => void
  /** `close()`, then the gateway store and the remote sessions. */
  readonly dispose: () => Promise<void>
}

export type RootCallInput<Key extends RootCallKey> =
  Calls[Key] extends CallSpec<infer Input, unknown, infer _Shape, boolean> ? Static<Input> : never

export type CanonicalMember<Key extends RootCallKey> = Member<Calls[Key], Key, false>
