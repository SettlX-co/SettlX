import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api';
import { useSession } from './session';

interface UserCtx {
  userId: string;            // the logged-in customer's userId (from session)
  wallet: string | null;
  provision: () => Promise<void>;
}
const Ctx = createContext<UserCtx>(null!);
export const useUser = () => useContext(Ctx);

export function UserProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const userId = session?.role === 'CUSTOMER' ? (session.userId ?? '') : '';
  const [wallet, setWallet] = useState<string | null>(null);

  // The customer's wallet was provisioned at seed time; provision() is idempotent
  // (the backend reuses an existing wallet for this userId) and just fetches the key.
  const provision = async () => {
    if (!userId) return;
    const r = await api.provisionWallet(userId);
    setWallet(r.publicKey);
  };

  // Auto-resolve the wallet whenever the logged-in customer changes.
  useEffect(() => {
    setWallet(null);
    if (userId) {
      api.provisionWallet(userId).then((r) => setWallet(r.publicKey)).catch(() => {});
    }
  }, [userId]);

  return <Ctx.Provider value={{ userId, wallet, provision }}>{children}</Ctx.Provider>;
}
