// Phase B · M6 Autopilot & Mechanical Read-Only Verifier constants & enums (I15, I16, F13).

export const AutopilotTriggerKind = Object.freeze({
  cron: 'cron',
  webhook: 'webhook',
  manual: 'manual',
});

export const AutopilotTemplateKind = Object.freeze({
  singleSandbox: 'single_sandbox',
  coderVerifier: 'coder_verifier',
  verifierOnly: 'verifier_only',
});

export const AutopilotRuleState = Object.freeze({
  enabled: 'enabled',
  paused: 'paused',
  removed: 'removed',
});

export const AutopilotRunState = Object.freeze({
  queued: 'queued',
  coding: 'coding',
  verifying: 'verifying',
  awaitingHuman: 'awaiting_human',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
});

export const WebhookProvider = Object.freeze({
  github: 'github',
  gitlab: 'gitlab',
  genericSigned: 'generic_signed',
});

export const ApprovalOnTimeout = Object.freeze({
  deny: 'deny',
  interrupt: 'interrupt',
});

export const VerifierVerdict = Object.freeze({
  pass: 'pass',
  fail: 'fail',
  needsHuman: 'needs_human',
});

export const AUTOPILOT_LIMITS = Object.freeze({
  minCronMinutes: 5,
  minApprovalTimeoutSec: 30,
  defaultApprovalTimeoutSec: 300,
  maxApprovalTimeoutSec: 3600,
  maxConcurrentPerRule: 3,
  defaultConcurrentPerRule: 1,
  defaultGlobalConcurrent: 5,
  maxGlobalConcurrent: 10,
  defaultDailyCap: 10,
  maxDailyCap: 50,
  defaultMinIntervalSec: 60,
  maxVerifyRounds: 3,
  defaultVerifyRounds: 1,
  circuitBreakerFailures: 3,
  maxWebhookBodyBytes: 256 * 1024,
  webhookReadTimeoutMs: 10_000,
  webhookSkewSec: 300,
  maxWebhookPayloadBytes: 16 * 1024,
  runRetentionDays: 30,
});
