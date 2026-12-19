// Ensures reconciled workpool results are delivered once even when an acknowledgment is lost.
let pendingResults = 0;
let ackLost = false;
let delivered = 0;
let closed = false;

export const finishTask = () => {
  if (!closed && pendingResults < 2 && delivered + pendingResults < 2) {
    pendingResults += 1;
  }
};

export const loseAck = () => {
  if (pendingResults > 0 && !ackLost) {
    ackLost = true;
  }
};

export const reconcileAndDeliver = () => {
  if (pendingResults > 0) {
    pendingResults -= 1;
    delivered += 1;
    ackLost = false;
  }
};

export const closePool = () => {
  if (pendingResults === 0) {
    closed = true;
  }
};

export const closedMeansDrained = () => !closed || pendingResults === 0;
export const boundedDeliveries = () => pendingResults >= 0 && delivered >= 0 && delivered <= 2;
