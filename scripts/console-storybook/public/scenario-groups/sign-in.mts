import type { StoryAction } from "../../story-action.mts";

type SignInRule = {
  path: `/api/auth/${string}`;
  method?: "GET" | "POST";
} & (
  | {
      status: number;
      delayMs?: number;
      bodyError?: never;
      hold?: never;
      once?: never;
      data?: never;
    }
  | {
      path: "/api/auth/providers";
      method: "GET";
      delayMs: number;
      status?: never;
      bodyError?: never;
      hold?: never;
      once?: never;
      data?: never;
    }
  | { bodyError: true; status?: never; hold?: never; once?: never; data?: never }
  | { hold: true; status?: never; bodyError?: never; once?: never; data?: never }
  | {
      path: "/api/auth/session";
      method: "GET";
      once: true;
      data: {
        authenticated: true;
        user: {
          id: "storybook-operator";
          name: "Demo Operator";
          email: "operator@example.com";
        };
        sessionKey?: never;
      };
      status?: never;
      bodyError?: never;
      hold?: never;
    }
);

export type NamedOidcProvider = {
  key: string;
  route: "oidc" | `oidc/${string}`;
  label: string;
  authorizationUrl: string;
};

const partner = {
  key: "partner",
  route: "oidc/partner",
  label: "Partner SSO",
  authorizationUrl: "https://partner.example.test/authorize",
} satisfies NamedOidcProvider;

// Stories select a public demonstration identity. Only these fixed fields
// belong in the pending record shared with the Console.
export const pendingProviders = {
  google: { route: "google", label: "Google" },
  oidc: { route: "oidc", label: "single sign-on" },
  partner: { route: partner.route, label: partner.label },
} satisfies Record<string, { route: "google" | NamedOidcProvider["route"]; label: string }>;

export type PendingSignIn = keyof typeof pendingProviders;

type SignInScenario = {
  group: "Pages/Sign in";
  name: string;
  description: string;
  path?: `/console/${string}`;
  signedOut?: true;
  buildRevision?: string;
  oidcEnabled?: true;
  oidcProviders?: readonly NamedOidcProvider[];
  googleEnabled?: true;
  passwordRecoveryOnly?: true;
  pendingSignIn?: PendingSignIn;
  expiredSession?: true;
  steps?: readonly string[];
  gap?: string;
  actions?: readonly StoryAction[];
  rules?: readonly SignInRule[];
};

export function signInScenarios({
  draft,
  click,
  account,
}: {
  draft: `/console/${string}`;
  click(text: string): { click: string };
  account: readonly { selector: string; click: boolean }[];
}) {
  const submitPassword = [
    { selector: "#username", value: "operator@example.com" },
    { selector: "#password", value: "demo-only" },
    click("Sign in"),
  ];
  return {
    login: {
      group: "Pages/Sign in",
      name: "Signed out",
      path: "/console/login",
      signedOut: true,
      buildRevision: "1234567890abcdef1234567890abcdef12345678",
      description:
        "The email and password form, and a footer naming the build. Any nonempty demo email/password signs into this fixture.",
    },
    oidcLogin: {
      group: "Pages/Sign in",
      name: "OIDC enabled",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      rules: [
        { path: "/api/auth/providers/oidc/start", method: "POST", delayMs: 5000, status: 403 },
        { path: "/api/auth/sign-in/email", method: "POST", delayMs: 5000, status: 401 },
      ],
      description:
        "Provider discovery adds Continue with single sign-on beside the password form. Delayed refusals let you inspect keyboard focus during either sign-in request; this fixture never navigates to OIDC.",
      steps: [
        "Enter a demo email and password, then Tab to Sign in and press Enter. Focus stays on Sign in while the provider button is disabled.",
        "Press Enter and Space again while waiting. After the refusal, focus stays on Sign in and both buttons are available.",
        "Retry, then press Shift+Tab while waiting. Focus moves to Password and stays there after the refusal.",
        "Tab to Continue with single sign-on and press Enter. Repeat Enter and Space while waiting: focus stays on the provider button through the refusal.",
      ],
      gap: "An administrator must attach the OIDC subject to an existing account through the API. Enrollment, account creation, and recovery administration have no console controls. OAuth navigation and session issuance require backend verification.",
    },
    oidcMultiple: {
      group: "Pages/Sign in",
      name: "Multiple OIDC providers",
      path: "/console/login",
      signedOut: true,
      oidcProviders: [
        {
          key: "corp",
          route: "oidc",
          label: "Corp SSO",
          authorizationUrl: "https://corp.example.test/authorize",
        },
        partner,
      ],
      rules: [{ path: "/api/auth/providers/oidc/start", method: "POST", status: 429 }],
      description:
        "Corp SSO keeps the original OIDC route. Partner SSO uses its named route. Both buttons appear once, in that order.",
      steps: [
        "Choose Corp SSO. The Console asks you to wait before trying again.",
        "Choose Partner SSO. The Console names the unavailable provider and still offers password sign-in.",
      ],
    },
    oidcNamedRecovery: {
      group: "Pages/Sign in",
      name: "Named OIDC, recovery-only password",
      path: "/console/login",
      signedOut: true,
      oidcProviders: [partner],
      passwordRecoveryOnly: true,
      description:
        "Only Partner SSO offers ordinary sign-in. The recovery account can still use a password.",
      steps: [
        "Choose Partner SSO. Check that the error names Partner SSO and the password form stays hidden.",
        "Choose Recovery sign-in. Check that Email receives focus and the hint identifies the recovery account.",
      ],
    },
    oidcUnconfirmed: {
      group: "Pages/Sign in",
      name: "Unconfirmed sign-in in a shared browser",
      path: "/console/?authError=oidc&authReason=account-disabled",
      oidcProviders: [partner],
      pendingSignIn: "partner",
      description:
        "Another sign-in set the browser cookie. The error names a different provider, so the tab asks you to start again and keeps the other session private.",
      steps: [
        "Check that the Console asks you to start again without saying your account is disabled.",
        "Enter a demo email and password and choose Sign in to open the Console.",
      ],
    },
    oidcMissingAttempt: {
      group: "Pages/Sign in",
      name: "OIDC refusal without a saved attempt",
      path: "/console/?authError=oidc",
      oidcEnabled: true,
      rules: [{ path: "/api/auth/sign-in/email", method: "POST", bodyError: true }],
      description:
        "The tab lost its attempt. The callback shows the generic single sign-on refusal even though the browser has a session.",
      steps: [
        "Open Multiple OIDC providers first, then open or reset this story. The message and button must both say single sign-on.",
        "Submit the demo password form. The interrupted reply asks you to start sign-in again. It cannot confirm the shared session.",
      ],
    },
    oidcNoUsableProvider: {
      group: "Pages/Sign in",
      name: "Recovery when no provider is usable",
      path: "/console/login",
      signedOut: true,
      oidcProviders: [{ ...partner, authorizationUrl: "http://partner.example.test/authorize" }],
      passwordRecoveryOnly: true,
      description:
        "Discovery returned an insecure endpoint. Ordinary sign-in is unavailable. Choose Recovery sign-in to open the recovery form.",
    },
    oidcUnavailable: {
      group: "Pages/Sign in",
      name: "OIDC unavailable",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      actions: [click("Continue with single sign-on")],
      description: "A failed OIDC start leaves password sign-in and a deliberate retry available.",
    },
    oidcRateLimited: {
      group: "Pages/Sign in",
      name: "OIDC rate limited",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      rules: [{ path: "/api/auth/providers/oidc/start", method: "POST", status: 429 }],
      actions: [click("Continue with single sign-on")],
      description: "Admission refusal asks the user to wait without automatically retrying.",
    },
    recoveryOnlyLogin: {
      group: "Pages/Sign in",
      name: "Recovery-only password",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      googleEnabled: true,
      passwordRecoveryOnly: true,
      rules: [{ path: "/api/auth/providers", method: "GET", delayMs: 5000 }],
      description:
        "With OCC_AUTH_PASSWORD_SIGN_IN=recovery-only, ordinary accounts continue with OIDC or Google. The password form stays behind Recovery sign-in while provider discovery is pending.",
      steps: [
        "Open or reset the story. Checking sign-in methods and Recovery sign-in appear; Email and Password are hidden. When discovery finishes, the provider buttons appear and the form stays hidden.",
        "Reset and immediately select Recovery sign-in. Email gains focus and remains focused when discovery finishes, with the recovery hint visible.",
        "Type a demo email: the explicitly opened form remains usable without submitting a password request.",
      ],
    },
    recoveryOnlyForm: {
      group: "Pages/Sign in",
      name: "Recovery sign-in form",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      passwordRecoveryOnly: true,
      rules: [{ path: "/api/auth/sign-in/email", method: "POST", status: 401 }],
      actions: [
        click("Recovery sign-in"),
        { selector: "#username", value: "member@example.com" },
        { selector: "#password", value: "demo-only" },
        click("Sign in"),
      ],
      description:
        "Recovery sign-in reveals the password form. A refused password explains that only the recovery account can use one.",
    },
    recoveryOnlyCallbackRejected: {
      group: "Pages/Sign in",
      name: "Recovery-only OIDC callback rejected",
      path: "/console/?authError=oidc",
      pendingSignIn: "oidc",
      signedOut: true,
      oidcEnabled: true,
      passwordRecoveryOnly: true,
      description:
        "Without a password to fall back on, a rejected callback points the user to an administrator.",
    },
    oidcCallbackRejected: {
      group: "Pages/Sign in",
      name: "OIDC callback rejected",
      path: "/console/?authError=oidc",
      pendingSignIn: "oidc",
      signedOut: true,
      oidcEnabled: true,
      description:
        "A rejected callback shows the generic sign-in error and keeps password recovery available.",
    },
    oidcResultRejected: {
      group: "Pages/Sign in",
      name: "OIDC result not confirmed",
      path: "/console/",
      pendingSignIn: "oidc",
      oidcEnabled: true,
      rules: [{ path: "/api/auth/providers/oidc/result", method: "POST", status: 401 }],
      description:
        "The tab that started OIDC sign-in could not confirm that the current session is the one its attempt created, so it shows the sign-in error instead of adopting that session.",
    },
    googleLogin: {
      group: "Pages/Sign in",
      name: "Google enabled",
      path: "/console/login",
      signedOut: true,
      oidcEnabled: true,
      googleEnabled: true,
      description:
        "Provider discovery adds Continue with Google beside the password form and any other configured provider. Clicking it demonstrates an unavailable provider; this fixture never navigates to Google.",
      steps: [
        "Check the Google icon and both provider labels, then select either button to see the unavailable message.",
      ],
      gap: "An administrator must attach the Google subject identifier to an existing account through the API. Email addresses never match an account. OAuth navigation and session issuance require backend verification.",
    },
    googleUnavailable: {
      group: "Pages/Sign in",
      name: "Google unavailable",
      path: "/console/login",
      signedOut: true,
      googleEnabled: true,
      actions: [click("Continue with Google")],
      description:
        "A failed Google start leaves password sign-in and a deliberate retry available.",
    },
    googleCallbackRejected: {
      group: "Pages/Sign in",
      name: "Google callback rejected",
      path: "/console/?authError=google",
      pendingSignIn: "google",
      signedOut: true,
      googleEnabled: true,
      description:
        "A rejected Google callback shows the generic sign-in error and keeps password recovery available.",
    },
    googleAccountDisabled: {
      group: "Pages/Sign in",
      name: "Google account disabled",
      path: "/console/?authError=google&authReason=account-disabled",
      pendingSignIn: "google",
      signedOut: true,
      googleEnabled: true,
      description:
        "Google authenticated an identity attached to a disabled account, so the page says the account is disabled and names an administrator, not a retry, password or identity attach.",
    },
    recoveryOnlyAccountDisabled: {
      group: "Pages/Sign in",
      name: "Recovery-only account disabled",
      path: "/console/?authError=oidc&authReason=account-disabled",
      pendingSignIn: "oidc",
      signedOut: true,
      oidcEnabled: true,
      passwordRecoveryOnly: true,
      description:
        "With recovery-only password sign-in, a disabled account's OIDC sign-in gives the same administrator advice.",
    },
    recoveryOnlyProviderUnavailable: {
      group: "Pages/Sign in",
      name: "Recovery-only provider outage",
      path: "/console/?authError=oidc&authReason=provider-unavailable",
      pendingSignIn: "oidc",
      signedOut: true,
      oidcEnabled: true,
      passwordRecoveryOnly: true,
      description:
        "The provider could not answer or refused the client, so the page says sign-in is unavailable right now and points administrators to Recovery sign-in, not to an identity attach.",
    },
    googleResultRejected: {
      group: "Pages/Sign in",
      name: "Google result not confirmed",
      path: "/console/",
      pendingSignIn: "google",
      googleEnabled: true,
      rules: [{ path: "/api/auth/providers/google/result", method: "POST", status: 401 }],
      description:
        "The tab that started Google sign-in could not confirm that the current session is the one its attempt created, so it shows the sign-in error instead of adopting that session.",
    },
    providerDiscoveryUnavailable: {
      group: "Pages/Sign in",
      name: "Provider discovery unavailable",
      path: "/console/login",
      signedOut: true,
      rules: [{ path: "/api/auth/providers", status: 503, delayMs: 5000 }],
      description:
        "Failed provider discovery leaves the password form usable without provider buttons.",
      steps: [
        "Immediately Tab to Recovery sign-in without activating it. When discovery fails, the password form appears and Email receives keyboard focus.",
        "Type a demo email. If you move focus away while waiting instead, the form appears without taking focus back.",
      ],
    },
    loginError: {
      group: "Pages/Sign in",
      name: "Invalid credentials",
      path: "/console/login",
      signedOut: true,
      rules: [{ path: "/api/auth/sign-in/email", method: "POST", status: 401 }],
      actions: submitPassword,
      description: "A rejected sign-in leaves the form available for retry.",
    },
    passwordSignInUnconfirmed: {
      group: "Pages/Sign in",
      name: "Password sign-in unconfirmed",
      path: "/console/login",
      signedOut: true,
      rules: [{ path: "/api/auth/sign-in/email", method: "POST", bodyError: true }],
      actions: submitPassword,
      description:
        "An interrupted password response leaves the result unknown. Reload to check the session before entering the password again.",
    },
    expired: {
      group: "Pages/Sign in",
      name: "Session expired",
      path: draft,
      signedOut: true,
      expiredSession: true,
      description:
        "A protected deep link in a tab whose session expired says so, redirects to sign-in and retains the return destination.",
      steps: [
        "Sign in with the fixture credentials and confirm the Agent draft page returns.",
        "Confirm no draft is saved or deployment started by signing in.",
      ],
    },
    firstVisit: {
      group: "Pages/Sign in",
      name: "Deep link, first visit",
      path: draft,
      signedOut: true,
      description:
        "A first visit to a protected deep link asks to sign in without saying a session expired, and retains the return destination.",
      steps: ["Sign in with the fixture credentials and confirm the Agent draft page returns."],
    },
    sessionUnavailable: {
      group: "Pages/Sign in",
      name: "Session unavailable",
      rules: [{ path: "/api/auth/session", status: 503 }],
      description: "The console cannot verify the session. Private data stays hidden.",
    },
    missingSessionBindingRetry: {
      group: "Pages/Sign in",
      name: "Missing session binding, retry",
      rules: [
        {
          path: "/api/auth/session",
          method: "GET",
          once: true,
          data: {
            authenticated: true,
            user: {
              id: "storybook-operator",
              name: "Demo Operator",
              email: "operator@example.com",
            },
          },
        },
      ],
      description:
        "Simulated session recovery: the first authenticated response has no session binding. Retry uses the ordinary bound fixture session.",
      steps: [
        "Observe Session unavailable with private content and console navigation hidden.",
        "Choose Retry and confirm the Agents page appears.",
      ],
    },
    loading: {
      group: "Pages/Sign in",
      name: "Checking session",
      rules: [{ path: "/api/auth/session", hold: true }],
      description:
        "Reload with the entry script throttled: “Loading OpenClaw Enterprise…” appears before it runs, then becomes “Checking session…” in the same place.",
      steps: [
        "Check that neither console navigation nor a sign-in form appears while the session is unknown.",
        "Wait for Session unavailable, then choose Retry to repeat the check.",
      ],
    },
    logoutFailure: {
      group: "Pages/Sign in",
      name: "Sign-out unconfirmed",
      rules: [{ path: "/api/auth/sign-out", method: "POST", status: 503 }],
      actions: [...account, click("Sign out")],
      description:
        "Failed sign-out with a still-active session hides private content until revocation can be confirmed.",
    },
  } satisfies Record<string, SignInScenario>;
}
