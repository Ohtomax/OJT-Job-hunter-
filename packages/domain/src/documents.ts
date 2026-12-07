export const documentCategories = [
  "application_form", "letter_of_intent", "endorsement_letter", "ojt_acceptance", "training_agreement",
  "work_extension_waiver", "dtr", "weekly_journal", "evaluation_form", "ojt_log_sheet",
] as const;

export const documentPurposes = ["template", "submission"] as const;
export const documentStatuses = ["uploaded", "checking", "ready", "failed"] as const;
