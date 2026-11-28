import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type AllowAdd,
  type Expect,
  ExpectSchema,
  type FailureAnswer,
  VERB_SPECS,
  type WireEncoding,
} from '@agentpay/solana/contract';
import { type Command, type CommandCall, refuse, requiredFlag, stringFlag } from '../frame.ts';

/**
 * `sign-transaction --chain C [--wallet W] [--origin U] [--encoding base64|base58] [--max-out N]
 * [--expect @file | --expect-message-sha256 H] [--allow-add cu-limit,cu-price,lighthouse]`: stdin
 * is the wire transaction with its signature slots, in `--encoding`; the answer's `wire` is the
 * same bytes with only this wallet's slot filled. `--allow-add` is checked and recorded, and this
 * build adds nothing, so the message bytes never change. What the caller passes only narrows.
 */

/** The most bytes an `--expect` file may hold. */
export const EXPECT_MAX_BYTES = 65_536;

export const signTransactionCommand: Command = {
  name: 'sign-transaction',
  spec: VERB_SPECS['sign-transaction'],
  run: async (call) => {
    const expect = expectOf(call);
    if (expect !== undefined && 'ok' in expect) return expect;
    const wallet = stringFlag(call, 'wallet');
    const origin = stringFlag(call, 'origin');
    const maxOut = stringFlag(call, 'max-out');
    const sha = stringFlag(call, 'expect-message-sha256');
    const allowAdd = stringFlag(call, 'allow-add');
    return call.service.signTransaction({
      // A wire in base64 or base58 holds no whitespace: a trailing newline from `echo` is not part
      // of it, and dropping it changes no byte of the transaction.
      transaction: new TextDecoder().decode(call.stdin).trim(),
      chain: requiredFlag(call, 'chain'),
      encoding: requiredFlag(call, 'encoding') as WireEncoding,
      ...(wallet === undefined ? {} : { wallet }),
      ...(origin === undefined ? {} : { origin }),
      ...(maxOut === undefined ? {} : { maxOut }),
      ...(expect === undefined ? {} : { expect }),
      ...(sha === undefined ? {} : { expectMessageSha256: sha }),
      ...(allowAdd === undefined ? {} : { allowAdd: allowAdd.split(',') as AllowAdd[] }),
    });
  },
};

/**
 * `--expect @<file>`: the file's `Expect` JSON, or exit 2 naming the file when it is not `@`-led,
 * cannot be read, is too large, or does not match the schema.
 */
function expectOf(call: CommandCall): Expect | FailureAnswer | undefined {
  const value = stringFlag(call, 'expect');
  if (value === undefined) return undefined;
  if (!value.startsWith('@') || value.length < 2) {
    return refuse('usage', '--expect takes @<file>: a file holding the Expect JSON');
  }
  const path = resolve(call.cwd, value.slice(1));
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return refuse('usage', `--expect ${path} is not a regular file`);
    if (stat.size > EXPECT_MAX_BYTES) {
      return refuse('usage', `--expect ${path} holds more than ${EXPECT_MAX_BYTES} bytes`);
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // Nothing readable is there: the value may be anything an agent typed.
    return refuse(
      'usage',
      `--expect takes @<file>, and no file can be read at the path given: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refuse('usage', `--expect ${path} is not JSON`);
  }
  const parsed = ExpectSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where =
      issue === undefined || issue.path.length === 0
        ? ''
        : ` at ${issue.path.map(String).join('.')}`;
    return refuse(
      'usage',
      `--expect ${path} is not an Expect (to[], memo, fee_payer)${where}: ${issue?.message ?? 'invalid'}`,
    );
  }
  return parsed.data;
}
