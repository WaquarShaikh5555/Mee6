/**
 * "Continue with Google". Used on every screen that starts a session, so the
 * option is the same everywhere.
 */

import { useRouter } from 'expo-router';

import { useAuth } from '@/auth/AuthProvider';
import { isSupabaseConfigured } from '@/auth/supabaseClient';
import { Button } from '@/ui/Button';

export function GoogleSignInButton({ onDone }: { onDone?: () => void }) {
  const router = useRouter();
  const { signInWithGoogle, isSubmitting } = useAuth();

  // The preview build has no identity provider; offering a button that cannot
  // work would only produce an error.
  if (!isSupabaseConfigured()) return null;

  return (
    <Button
      label="Continue with Google"
      variant="secondary"
      icon="logo-google"
      loading={isSubmitting}
      onPress={async () => {
        const ok = await signInWithGoogle();
        if (ok) {
          onDone?.();
          router.replace('/');
        }
      }}
    />
  );
}
