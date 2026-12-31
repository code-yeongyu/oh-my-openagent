import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH } from "../agreements/types"

export const AGREEMENTS_LOG_FILE = AGREEMENTS_LOG_PATH
export const AGREEMENTS_LOG_EXCLUDE = ":(top,exclude,icase)" + AGREEMENTS_LOG_FILE
export const AGREEMENT_WRITE_REFUSAL = "Agreement files are protected. Use /agreements to change the rules."

export function isAgreementLog(path: string): boolean {
  const relative = path.toLowerCase()
  return relative === AGREEMENTS_LOG_FILE || relative.startsWith(AGREEMENTS_LOG_FILE + "/")
}

export function isAgreementFile(path: string): boolean {
  const relative = path.replaceAll("\\", "/").toLowerCase()
  return relative === AGREEMENTS_PATH || relative.startsWith(AGREEMENTS_PATH + "/") || isAgreementLog(relative)
}
