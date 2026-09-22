import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, isMfaChallenge, setSessionExpiredHandler, type MfaChallenge, type Session } from './api';
import { getAssertion } from './webauthn';
import { useToast } from './toast';
import { useTranslation } from 'react-i18next';

type Ctx = {
  session: Session | null;
  loading: boolean;
  // Resolves to a Session once signed in — or, if the account has a second
  // factor enrolled, to an MfaChallenge the caller must resolve via
  // verifyMfa() before a session exists.
  login: (email: string, password: string) => Promise<Session | MfaChallenge>;
  verifyMfa: (mfaToken: string, codeOrRecovery: { code: string } | { recoveryCode: string }) => Promise<void>;
  /** The same step, satisfied by a passkey instead of a typed code. */
  verifyMfaWithPasskey: (mfaToken: string) => Promise<void>;
  register: (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER' }) => Promise<void>;
  logout: () => Promise<void>;
};

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const toast = useToast();
  const { t } = useTranslation();

  // Read synchronously inside the handler below, rather than closing over
  // `session` from a stale render — and doubles as a guard so two requests
  // that both 401 around the same moment (e.g. Deals + its 30s poll) don't
  // fire the "session expired" toast twice.
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  useEffect(() => {
    api.me()
      .then(setSession)
      .catch(() => setSession(null)) // 401 = no active session, that's fine
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    setSessionExpiredHandler(() => {
      if (!sessionRef.current) return; // already signed out — nothing to announce
      sessionRef.current = null;
      setSession(null);
      toast.error(t('common.sessionExpired'));
    });
    return () => setSessionExpiredHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const login = async (email: string, password: string) => {
    const result = await api.login(email, password); // throws on bad creds; surfaced by caller
    if (!isMfaChallenge(result)) setSession(result);
    return result;
  };

  const verifyMfa = async (mfaToken: string, codeOrRecovery: { code: string } | { recoveryCode: string }) => {
    setSession(await api.mfaVerify(mfaToken, codeOrRecovery));
  };

  const verifyMfaWithPasskey = async (mfaToken: string) => {
    const options = await api.mfaWebAuthnLoginBegin(mfaToken);
    const { challenge, response } = await getAssertion(options);
    setSession(await api.mfaWebAuthnLoginComplete(mfaToken, challenge, response));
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
    <SessionContext.Provider value={{ session, loading, login, verifyMfa, verifyMfaWithPasskey, register, logout }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within a SessionProvider');
  return ctx;
}
