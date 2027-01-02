// Run with npx tla@0.0.24 consumer-start-scan.tla.ts -noTE
// One delivery consumer that starts at most three times and at most two sessions that get work at any point.
// Excludes the retry delay, other processes on the store and what a settled session does next.
type Phase = "down" | "listing" | "settling" | "sweeping" | "up";
let phase: Phase = "down";
let starts = 0;
let scans = 0;
let open = 0;
let covered = 0;

export const start = () => {
	if (phase !== "down" || starts >= 3) return;
	starts += 1;
	scans = 0;
	phase = "listing";
};

export const listOpenSessions = () => {
	if (phase !== "listing") return;
	scans += 1;
	covered = open;
	phase = "settling";
};

export const settleListed = () => {
	if (phase !== "settling") return;
	phase = "sweeping";
};

export const sweepListed = () => {
	if (phase !== "sweeping") return;
	phase = "up";
};

export const workArrives = () => {
	if (open >= 2) return;
	open += 1;
	if (phase !== "down" && phase !== "listing") covered += 1;
};

export const connectionDrops = () => {
	if (phase !== "up") return;
	phase = "down";
};

export const oneScanPerStart = () => scans <= 1;
export const noSessionIsMissed = () => phase !== "up" || covered === open;
