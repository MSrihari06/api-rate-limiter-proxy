export const CIRCUIT_STATES = {
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
};

export class CircuitBreaker {
  constructor({ failureThreshold = 5, resetTimeoutMs = 15_000, nowFn = Date.now } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.nowFn = nowFn;

    this.state = CIRCUIT_STATES.CLOSED;
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.halfOpenInFlight = false;
  }

  canRequest() {
    if (this.state === CIRCUIT_STATES.CLOSED) {
      return { allowed: true, probe: false };
    }

    if (this.state === CIRCUIT_STATES.OPEN) {
      if (this.nowFn() - this.openedAt >= this.resetTimeoutMs) {
        this.state = CIRCUIT_STATES.HALF_OPEN;
        this.halfOpenInFlight = true;
        return { allowed: true, probe: true };
      }
      return { allowed: false, probe: false };
    }

    // HALF_OPEN allows a single probe request at a time
    if (!this.halfOpenInFlight) {
      this.halfOpenInFlight = true;
      return { allowed: true, probe: true };
    }

    return { allowed: false, probe: false };
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.halfOpenInFlight = false;
    this.state = CIRCUIT_STATES.CLOSED;
  }

  recordFailure() {
    this.halfOpenInFlight = false;
    this.consecutiveFailures += 1;

    if (
      this.state === CIRCUIT_STATES.HALF_OPEN ||
      this.consecutiveFailures >= this.failureThreshold
    ) {
      this.state = CIRCUIT_STATES.OPEN;
      this.openedAt = this.nowFn();
    }
  }

  status() {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      openedAt: this.openedAt,
    };
  }
}
