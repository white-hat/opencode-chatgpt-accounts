export const preferenceDefaults = {
  compactionWarnings: false,
  warningThresholdPercent: 95,
  sessionKeepAlive: false,
  keepAliveMinutes: 30
}

export const thresholdRange = { min: 90, max: 99 }
export const minutesRange = { min: 1, max: 99 }
export type QuotaPreferences = typeof preferenceDefaults

function integer(value: unknown, fallback: number, { min, max }: { min: number; max: number }) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback
}

export function readQuotaPreferences(settings: Record<string, unknown>): QuotaPreferences {
  return {
    compactionWarnings: settings.compactionWarnings === true,
    warningThresholdPercent: integer(
      settings.warningThresholdPercent, preferenceDefaults.warningThresholdPercent, thresholdRange
    ),
    // Retain the user's preference while warnings are off; the worker requires both.
    sessionKeepAlive: settings.sessionKeepAlive === true,
    keepAliveMinutes: integer(settings.keepAliveMinutes, preferenceDefaults.keepAliveMinutes, minutesRange)
  }
}
