import { Link, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { GoogleSignInButton } from '@/auth/GoogleSignInButton';
import { useAuth } from '@/auth/AuthProvider';
import { DEMO_CODE } from '@/auth/demoAuthService';
import { validateCode, validateSignIn, hasErrors, type FieldErrors } from '@/auth/validation';
import { Button } from '@/ui/Button';
import { Screen } from '@/ui/Screen';
import { ScreenHeader } from '@/ui/ScreenHeader';
import { Text } from '@/ui/Text';
import { TextField } from '@/ui/TextField';
import { useTheme } from '@/theme/ThemeProvider';

/**
 * Two steps, and the second one is the point.
 *
 * 1. The password is checked and a one-time code is emailed to the address on
 *    the account.
 * 2. The code is entered. Only then is the session created.
 *
 * Every sign-in therefore proves the person can read the account's inbox.
 * Google sign-in is the other way in, and it proves the same thing through
 * Google's own account.
 */
export default function SignInScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { beginSignIn, completeSignIn, isSubmitting, error, clearError, isDemoMode } = useAuth();

  const [step, setStep] = useState<'credentials' | 'code'>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);

  async function sendCode() {
    clearError();
    setNotice(null);
    const errors = validateSignIn({ email, password });
    setFieldErrors(errors);
    if (hasErrors(errors)) return;

    const sent = await beginSignIn({ email, password });
    if (sent) {
      setCode('');
      setStep('code');
      setNotice(
        isDemoMode
          ? `Preview build: no email is sent. The code is ${DEMO_CODE}.`
          : `We emailed a code to ${email.trim()}. It is valid for one hour.`,
      );
    }
  }

  async function confirmCode() {
    clearError();
    const problem = validateCode(code);
    setCodeError(problem);
    if (problem) return;

    const ok = await completeSignIn({ email, code });
    if (ok) router.replace('/');
  }

  async function resend() {
    clearError();
    const sent = await beginSignIn({ email, password });
    setNotice(sent ? 'A new code is on its way.' : null);
  }

  if (step === 'code') {
    return (
      <Screen>
        <ScreenHeader title="Check your email" back />

        <View style={{ gap: theme.space.sm, paddingVertical: theme.space.xl }}>
          <Text variant="title2">Enter your code</Text>
          <Text variant="body" tone="secondary">
            {notice ?? `We emailed a code to ${email.trim()}.`}
          </Text>
          <Text variant="caption" tone="tertiary">
            Did not arrive? Check spam, or ask for a new one.
          </Text>
        </View>

        <View style={{ gap: theme.space.lg }}>
          <TextField
            label="Code"
            value={code}
            onChangeText={(value) => {
              setCode(value);
              setCodeError(undefined);
            }}
            error={codeError}
            placeholder="123456"
            keyboardType="number-pad"
            maxLength={10}
            autoComplete="one-time-code"
            textContentType="oneTimeCode"
            returnKeyType="go"
            onSubmitEditing={confirmCode}
          />

          {error ? (
            <View
              style={{
                backgroundColor: theme.colors.dangerSubtle,
                borderRadius: theme.radius.md,
                padding: theme.space.md,
              }}
            >
              <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
                {error}
              </Text>
            </View>
          ) : null}

          <Button label="Sign in" onPress={confirmCode} loading={isSubmitting} />
          <Button label="Send a new code" variant="ghost" onPress={resend} disabled={isSubmitting} />
          <Button
            label="Use a different account"
            variant="ghost"
            onPress={() => {
              clearError();
              setNotice(null);
              setStep('credentials');
            }}
          />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <ScreenHeader title="Sign in" back />

      <View style={{ gap: theme.space.sm, paddingVertical: theme.space.xl }}>
        <Text variant="title2">Welcome back</Text>
        <Text variant="body" tone="secondary">
          Sign in with Google, or with your email. We will send a code to confirm it is you.
        </Text>
      </View>

      <View style={{ gap: theme.space.lg }}>
        <GoogleSignInButton />

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space.sm }}>
          <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
          <Text variant="caption" tone="tertiary">
            or with email
          </Text>
          <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
        </View>

        <TextField
          label="Email"
          value={email}
          onChangeText={(value) => {
            setEmail(value);
            setFieldErrors((current) => ({ ...current, email: undefined }));
          }}
          error={fieldErrors.email}
          placeholder="you@example.com"
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          textContentType="emailAddress"
          returnKeyType="next"
        />

        <TextField
          label="Password"
          value={password}
          onChangeText={(value) => {
            setPassword(value);
            setFieldErrors((current) => ({ ...current, password: undefined }));
          }}
          error={fieldErrors.password}
          placeholder="Your password"
          secureTextEntry
          autoCapitalize="none"
          autoComplete="current-password"
          textContentType="password"
          returnKeyType="go"
          onSubmitEditing={sendCode}
        />

        <Button
          label="Forgot password?"
          variant="ghost"
          size="md"
          onPress={() => router.push('/forgot-password')}
        />

        {error ? (
          <View
            style={{
              backgroundColor: theme.colors.dangerSubtle,
              borderRadius: theme.radius.md,
              padding: theme.space.md,
            }}
          >
            <Text variant="footnote" tone="danger" accessibilityLiveRegion="polite">
              {error}
            </Text>
          </View>
        ) : null}

        <Button label="Continue with email" onPress={sendCode} loading={isSubmitting} />

        <View
          style={{
            flexDirection: 'row',
            justifyContent: 'center',
            gap: theme.space.xs,
            paddingTop: theme.space.sm,
          }}
        >
          <Text variant="subhead" tone="secondary">
            New here?
          </Text>
          <Link href="/sign-up" replace>
            <Text variant="subhead" tone="accent">
              Create an account
            </Text>
          </Link>
        </View>
      </View>
    </Screen>
  );
}
