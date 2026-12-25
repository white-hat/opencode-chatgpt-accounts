export const preferenceDefaults = {
  autoCompaction: false,
  warningThresholdPercent: 95
}

export const thresholdRange = { min: 90, max: 99 }
export type QuotaPreferences = typeof preferenceDefaults

function integer(value: unknown, fallback: number, { min, max }: { min: number; max: number }) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback
}

export function readQuotaPreferences(settings: Record<string, unknown>): QuotaPreferences {
  return {
    autoCompaction: settings.autoCompaction === true,
    warningThresholdPercent: integer(
      settings.warningThresholdPercent, preferenceDefaults.warningThresholdPercent, thresholdRange
    )
  }
}
