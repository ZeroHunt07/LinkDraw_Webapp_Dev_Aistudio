import React, { useState } from 'react';
import {
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
  Unlock,
  X,
} from 'lucide-react';
import type { WorkspaceBoard, WorkspacePrivacyConfig } from '../types/linkdraw';
import { hashWorkspacePasscode, verifyWorkspacePasscode } from '../lib/privacySecurity';

interface WorkspaceLockSetupModalProps {
  board: WorkspaceBoard;
  config: WorkspacePrivacyConfig | null;
  onSaveConfig: (opts: {
    locked: boolean;
    passcodeHash: string | null;
    blurImages: boolean;
    lockNow?: boolean;
  }) => Promise<void>;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

export const WorkspaceLockSetupModal: React.FC<WorkspaceLockSetupModalProps> = ({
  board,
  config,
  onSaveConfig,
  onNotify,
  onClose,
}) => {
  const hasExistingPasscode = Boolean(config?.passcodeHash);
  const [locked, setLocked] = useState<boolean>(config?.locked ?? true);
  const [blurImages, setBlurImages] = useState<boolean>(config?.blurImages ?? false);
  const [passcodeMode, setPasscodeMode] = useState<'keep' | 'set' | 'none'>(
    hasExistingPasscode ? 'keep' : 'set'
  );
  const [currentPasscode, setCurrentPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscodes, setShowPasscodes] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    try {
      setSaving(true);
      let nextHash: string | null = config?.passcodeHash ?? null;

      // Require current passcode if removing lock, clearing passcode, or changing passcode
      if (hasExistingPasscode && (!locked || passcodeMode === 'none' || passcodeMode === 'set')) {
        const ok = await verifyWorkspacePasscode(currentPasscode, config?.passcodeHash);
        if (!ok) {
          setError('Current passcode is incorrect.');
          setSaving(false);
          return;
        }
      }

      if (!locked) {
        nextHash = passcodeMode === 'keep' ? config?.passcodeHash ?? null : null;
      } else if (passcodeMode === 'set') {
        if (newPasscode.trim().length < 4) {
          setError('Enter at least 4 characters for the workspace passcode.');
          setSaving(false);
          return;
        }
        if (newPasscode !== confirmPasscode) {
          setError('Passcodes do not match.');
          setSaving(false);
          return;
        }
        nextHash = await hashWorkspacePasscode(newPasscode);
      } else if (passcodeMode === 'none') {
        nextHash = null;
      }

      await onSaveConfig({
        locked,
        passcodeHash: nextHash,
        blurImages,
        lockNow: locked,
      });
      onNotify(
        locked
          ? `Workspace "${board.title}" locked${blurImages ? ' & images blurred' : ''}.`
          : `Privacy settings updated for "${board.title}".`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save privacy settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden text-slate-900 dark:text-slate-100">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="p-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 shrink-0">
              <Lock className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">Workspace Lock &amp; Privacy</h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {board.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {/* Lock Toggle */}
          <label className="flex items-start justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-950/40">
            <div>
              <span className="text-sm font-medium block">Lock Workspace Access</span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Hide previews and require unlock before opening this workspace or viewing its notes.
              </span>
            </div>
            <input
              type="checkbox"
              checked={locked}
              onChange={(e) => setLocked(e.target.checked)}
              className="mt-1 w-4 h-4 accent-amber-600 shrink-0"
            />
          </label>

          {/* Blur Images Toggle */}
          <label className="flex items-start justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-950/40">
            <div>
              <span className="text-sm font-medium block">Blur All Images by Default</span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Automatically blur photos and video thumbnails on the canvas and in PDF exports.
              </span>
            </div>
            <input
              type="checkbox"
              checked={blurImages}
              onChange={(e) => setBlurImages(e.target.checked)}
              className="mt-1 w-4 h-4 accent-blue-600 shrink-0"
            />
          </label>

          {/* Passcode Configuration */}
          {locked && (
            <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3 bg-slate-50/60 dark:bg-slate-950/40">
              <div className="flex items-center justify-between">
                <span className="font-semibold flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-amber-600" />
                  Unlock Method
                </span>
                <button
                  type="button"
                  onClick={() => setShowPasscodes((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  {showPasscodes ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  {showPasscodes ? 'Hide' : 'Show'}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {hasExistingPasscode && (
                  <button
                    type="button"
                    onClick={() => setPasscodeMode('keep')}
                    className={`py-1.5 px-2 rounded-lg border font-medium whitespace-nowrap ${
                      passcodeMode === 'keep'
                        ? 'bg-amber-600 border-amber-600 text-white'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'
                    }`}
                  >
                    Keep Current PIN
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPasscodeMode('set')}
                  className={`py-1.5 px-2 rounded-lg border font-medium whitespace-nowrap ${
                    passcodeMode === 'set'
                      ? 'bg-amber-600 border-amber-600 text-white'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'
                  }`}
                >
                  {hasExistingPasscode ? 'Change PIN / Passcode' : 'Require Passcode / PIN'}
                </button>
                <button
                  type="button"
                  onClick={() => setPasscodeMode('none')}
                  className={`py-1.5 px-2 rounded-lg border font-medium whitespace-nowrap ${
                    passcodeMode === 'none'
                      ? 'bg-slate-900 dark:bg-slate-100 border-slate-900 dark:border-slate-100 text-white dark:text-slate-900'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'
                  }`}
                >
                  Quick Cover (No PIN)
                </button>
              </div>

              {hasExistingPasscode && passcodeMode !== 'keep' && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-1">
                    Current Passcode / PIN
                  </label>
                  <input
                    type={showPasscodes ? 'text' : 'password'}
                    required
                    value={currentPasscode}
                    onChange={(e) => setCurrentPasscode(e.target.value)}
                    placeholder="Enter existing passcode"
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
              )}

              {passcodeMode === 'set' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">
                      New Passcode / PIN
                    </label>
                    <input
                      type={showPasscodes ? 'text' : 'password'}
                      required
                      minLength={4}
                      value={newPasscode}
                      onChange={(e) => setNewPasscode(e.target.value)}
                      placeholder="Min 4 chars"
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">
                      Confirm Passcode
                    </label>
                    <input
                      type={showPasscodes ? 'text' : 'password'}
                      required
                      minLength={4}
                      value={confirmPasscode}
                      onChange={(e) => setConfirmPasscode(e.target.value)}
                      placeholder="Re-enter passcode"
                      className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                </div>
              )}

              {passcodeMode === 'none' && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Quick Cover blocks accidental clicks and hides board details until you explicitly confirm Unlock.
                </p>
              )}
            </div>
          )}

          {!locked && hasExistingPasscode && (
            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Enter Current Passcode to Unlock Permanently
              </label>
              <input
                type={showPasscodes ? 'text' : 'password'}
                required
                value={currentPasscode}
                onChange={(e) => setCurrentPasscode(e.target.value)}
                placeholder="Enter current passcode"
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
          )}

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold disabled:opacity-50"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : locked ? 'Lock Workspace' : 'Save Settings'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

interface UnlockWorkspaceModalProps {
  board: WorkspaceBoard;
  config: WorkspacePrivacyConfig;
  actionLabel?: string;
  onUnlockSession: () => void;
  onRemoveLockPermanently?: () => Promise<void>;
  onClose: () => void;
}

export const UnlockWorkspaceModal: React.FC<UnlockWorkspaceModalProps> = ({
  board,
  config,
  actionLabel = 'Open Workspace',
  onUnlockSession,
  onRemoveLockPermanently,
  onClose,
}) => {
  const requiresPasscode = Boolean(config.passcodeHash);
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const handleUnlock = async (removeLock: boolean) => {
    setError('');
    if (requiresPasscode) {
      setChecking(true);
      try {
        const valid = await verifyWorkspacePasscode(passcode, config.passcodeHash);
        if (!valid) {
          setError('Incorrect passcode. Please try again.');
          setChecking(false);
          return;
        }
      } catch {
        setError('Unable to verify passcode.');
        setChecking(false);
        return;
      }
    }

    try {
      if (removeLock && onRemoveLockPermanently) {
        await onRemoveLockPermanently();
      }
      onUnlockSession();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to unlock workspace.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden text-slate-900 dark:text-slate-100">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="p-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 shrink-0">
              <Lock className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">Workspace Locked</h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {board.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleUnlock(false);
          }}
          className="p-5 space-y-4 text-xs"
        >
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            {requiresPasscode
              ? 'This workspace is protected by a privacy lock. Enter its passcode to continue.'
              : 'This workspace is hidden under Privacy Cover to prevent accidental viewing.'}
          </p>

          {requiresPasscode && (
            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Passcode / PIN
              </label>
              <div className="relative">
                <input
                  type={showPasscode ? 'text' : 'password'}
                  autoFocus
                  required
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="Enter passcode"
                  className="w-full pl-3 pr-9 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                />
                <button
                  type="button"
                  onClick={() => setShowPasscode((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
          )}

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900">
              {error}
            </p>
          )}

          <div className="flex flex-col gap-2 pt-1">
            <button
              type="submit"
              disabled={checking || (requiresPasscode && !passcode.trim())}
              className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-semibold disabled:opacity-50"
            >
              <Unlock className="w-3.5 h-3.5" />
              <span>{checking ? 'Verifying...' : `Unlock & ${actionLabel}`}</span>
            </button>

            {onRemoveLockPermanently && (
              <button
                type="button"
                disabled={checking || (requiresPasscode && !passcode.trim())}
                onClick={() => void handleUnlock(true)}
                className="w-full py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 font-medium disabled:opacity-45"
              >
                Unlock &amp; Disable Lock
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};

interface LockedWorkspaceGateProps {
  board: WorkspaceBoard;
  hasPasscode: boolean;
  onRequestUnlock: () => void;
  onBackToWorkspaces: () => void;
}

export const LockedWorkspaceGate: React.FC<LockedWorkspaceGateProps> = ({
  board,
  hasPasscode,
  onRequestUnlock,
  onBackToWorkspaces,
}) => {
  return (
    <div className="h-full w-full flex items-center justify-center p-6 bg-slate-100/90 dark:bg-slate-950">
      <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-7 text-center space-y-4">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-600 dark:text-amber-400 flex items-center justify-center">
          <Lock className="w-7 h-7" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100 truncate">
            {board.title}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            {hasPasscode
              ? 'This workspace is locked. Enter its passcode to view the canvas, images, or linked tools.'
              : 'This workspace is currently hidden behind Privacy Lock so nobody accidentally sees its contents.'}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-2">
          <button
            type="button"
            onClick={onRequestUnlock}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold whitespace-nowrap shrink-0"
          >
            <Unlock className="w-4 h-4" />
            <span>Unlock Workspace</span>
          </button>
          <button
            type="button"
            onClick={onBackToWorkspaces}
            className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            Back to Workspaces
          </button>
        </div>
      </div>
    </div>
  );
};
