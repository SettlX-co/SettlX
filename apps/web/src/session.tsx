import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, type Session } from './api';

type Ctx = {
  session: Session | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER' }) => Promise<void>;
  logout: () => Promise<void>;
};

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api.me()
      .then(setSession)
      .catch(() => setSession(null)) // 401 = no active session, that's fine
      .finally(() => setLoading(false));
  }, []);

  const login = async (email: string, password: string) => {
    const s = await api.login(email, password); // throws on bad creds; surfaced by caller
    setSession(s);
  };

  // Signup returns a session, so the new account is signed in without a second
  // round trip — and without the caller having to hold the password to replay
  // it against /login.
  const register = async (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER' }) => {
    setSession(await api.register(input));
  };

  const logout = async () => {
    try { await api.logout(); } finally { setSession(null); }
  };

  return (
    <SessionContext.Provider value={{ session, loading, login, register, logout }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within a SessionProvider');
  return ctx;
}
