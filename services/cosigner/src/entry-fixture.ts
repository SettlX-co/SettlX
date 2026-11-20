import { Address, Keypair, nativeToScVal, xdr, StrKey } from '@stellar/stellar-sdk';

/**
 * Test-only: a Soroban authorisation entry shaped like the one the
 * deal-engine's simulation hands the co-signer for `vault.propose`.
 */
export function proposeEntry(o: {
  fn?: string; credential: string; b?: string; nested?: number; args?: xdr.ScVal[];
  vault?: string; a?: string; to?: string; amount?: bigint; salt?: Buffer;
}) {
  const vault = o.vault ?? StrKey.encodeContract(Buffer.alloc(32, 7));
  const a = o.a ?? Keypair.random().publicKey();
  const to = o.to ?? Keypair.random().publicKey();
  const amount = o.amount ?? 5n;
  const salt = o.salt ?? Buffer.alloc(32, 1);
  const args = o.args ?? [
    new Address(a).toScVal(), new Address(o.b ?? o.credential).toScVal(), new Address(to).toScVal(),
    nativeToScVal(amount, { type: 'i128' }), nativeToScVal(salt),
  ];
  const inv = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(vault).toScAddress(), functionName: o.fn ?? 'propose', args })),
    subInvocations: Array.from({ length: o.nested ?? 0 }, () => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(vault).toScAddress(), functionName: 'x', args: [] })),
      subInvocations: [] })),
  });
  const cred = xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
    address: new Address(o.credential).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
  }));
  return { xdr: new xdr.SorobanAuthorizationEntry({ credentials: cred, rootInvocation: inv }).toXDR('base64'), vault, a, to, amount, salt };
}
