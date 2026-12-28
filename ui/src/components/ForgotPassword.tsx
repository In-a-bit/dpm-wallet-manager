import { useState, type FormEvent } from "react";
import { api, ApiError, errorMessage } from "../api";
import { MIN_PASSWORD, passwordProblem } from "../passwords";
import { CopyButton } from "./Copy";
import { Field } from "./Field";
import { Modal } from "./Modal";

const RESET_COMMAND = "~/dpm-custody/dpm-custody reset-password";

interface Props {
  username: string;
  onClose: () => void;
  onReset: (username: string) => void;
}

/**
 * Two ways back in. An admin API key can already set any user's password over the API, so the form
 * gives it no new power; without a key, being able to run a command on the server is the proof.
 */
export function ForgotPassword({ username, onClose, onReset }: Props) {
  return (
    <Modal title="Forgot your password?" onClose={onClose}>
      <div className="stack">
        <AdminKeyForm initialUsername={username} onReset={onReset} />
        <details>
          <summary>I don't have an admin API key</summary>
          <p className="muted">Ask another owner to set a new password for you under Users.</p>
          <p className="muted">
            Or open a terminal on the computer the wallet manager runs on, run this command, and type a new password:
          </p>
          <div className="secret">
            <code>{RESET_COMMAND}</code>
            <CopyButton value={RESET_COMMAND} />
          </div>
          <p className="muted small-text">If it was installed in another folder, use that folder instead of ~/dpm-custody.</p>
        </details>
      </div>
    </Modal>
  );
}

/** The key lives only in this component's state: it goes out with the reset and is never stored. */
function AdminKeyForm({ initialUsername, onReset }: { initialUsername: string; onReset: Props["onReset"] }) {
  const [username, setUsername] = useState(initialUsername);
  const [adminKey, setAdminKey] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      onReset(await api.resetPasswordWithKey(adminKey.trim(), username.trim(), password));
    } catch (err) {
      setError(resetError(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={submit}>
      <Field label="Username">
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
      </Field>
      <Field label="Admin API key" hint="Starts with dpmm_ and has _ad_ in it. It is used once and not saved.">
        <input
          type="password"
          value={adminKey}
          onChange={(e) => setAdminKey(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </Field>
      <Field label="New password" hint={`At least ${MIN_PASSWORD} characters.`}>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
          required
        />
      </Field>
      <Field label="New password again">
        <input
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          autoComplete="new-password"
          required
        />
      </Field>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        className="primary wide"
        disabled={busy || !username.trim() || !adminKey.trim() || !password || !confirm}
      >
        {busy ? "Changing…" : "Set new password"}
      </button>
    </form>
  );
}

function resetError(err: unknown): string {
  if (err instanceof ApiError && err.status === 401) return "That API key is not valid.";
  if (err instanceof ApiError && err.status === 403) return "That API key is not an admin key.";
  return errorMessage(err);
}
