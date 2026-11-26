import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, isMfaChallenge, setSessionExpiredHandler, setWebauthnRequiredHandler, type MfaChallenge, type Rails, type Session } from './api';
import { getAssertion } from './webauthn';
import { useToast } from './toast';
import { lock } from './signing';
import { forgetPermits } from './securex-sign';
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
  register: (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER'; rails: Rails }) => Promise<void>;
  /**
   * The invitee's registration (the invitation link): sets the password and the rails and signs in with the session
   * the engine returns, as `register` does. `beforeSignIn` runs first with the deal naming them, if any, so the page
   * can say where to land before the signed-in app replaces it.
   */
  acceptInvite: (input: { token: string; password: string; rails: Rails }, beforeSignIn?: (dealId: string | undefined) => void) => Promise<void>;
  logout: () => Promise<void>;
  /**
   * This session signed in with a password (and perhaps a code), and the
   * deployment requires operators to have used a passkey. Nothing an
   * operator does will work until they sign in again with one.
   */
  webauthnRequired: boolean;
};

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [webauthnRequired, setWebauthnRequired] = useState(false);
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
      // An expired session ends the person's use of the tab as a sign-out does.
      lock();
      forgetPermits();
      setSession(null);
      toast.error(t('common.sessionExpired'));
    });
    return () => setSessionExpiredHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Not a toast. A toast is gone in four seconds and this condition lasts
    // until the user signs in again -- so it would reappear on every click
    // with no explanation of how to make it stop.
    setWebauthnRequiredHandler(() => setWebauthnRequired(true));
    return () => setWebauthnRequiredHandler(null);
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
    // This session DID use a passkey, which is exactly what the gate wants.
    setWebauthnRequired(false);
  };

  // Signup returns a session, so the new account is signed in without a second
  // round trip — and without the caller having to hold the password to replay
  // it against /login.
  const register = async (input: { email: string; password: string; displayName?: string; party: 'BUYER' | 'SELLER'; rails: Rails }) => {
    setSession(await api.register(input));
  };


  const logout = async () => {
    // The key vault is open for this tab, not for this person: whoever signs
    // in next in the same tab must not find the previous user's vault open
    // (and so sign with their keys). Locked before anything else, so a failed
    // sign-out request leaves it locked too.
    lock();
    forgetPermits();
    // Clears the passkey requirement too: the only way out of it is to sign
    // in again, and leaving the flag set would show the same blocking screen
    // to whoever signs in next -- including the operator who just did it
    // correctly.
    try { await api.logout(); } finally { setSession(null); setWebauthnRequired(false); }
  };

  // The register page refuses to run while someone is signed in (it offers to sign them out first); this signs out
  // anyway if a session is still here, so another account's open tabs never find their cookie swapped under them
  // with the vault still open.
  const acceptInvite = async (input: { token: string; password: string; rails: Rails }, beforeSignIn?: (dealId: string | undefined) => void) => {
    if (sessionRef.current) await logout();
    const { dealId, ...s } = await api.acceptInvite(input);
    beforeSignIn?.(dealId);
    setSession(s);
  };

  return (
    <SessionContext.Provider value={{ session, loading, login, verifyMfa, verifyMfaWithPasskey, register, acceptInvite, logout, webauthnRequired }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within a SessionProvider');
  return ctx;
}
