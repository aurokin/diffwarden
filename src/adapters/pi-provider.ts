import type { ReviewReviewerConfig } from "./types.js";

/** Pi 1.0.3 renamed this provider and dropped the old name. */
export const piLegacyAzureProvider = "azure-openai-responses";
const piAzureProvider = "azure";

export function usesLegacyPiAzureProvider(reviewer: ReviewReviewerConfig): boolean {
  return (
    reviewer.provider === piLegacyAzureProvider ||
    reviewer.model?.startsWith(`${piLegacyAzureProvider}/`) === true
  );
}

/** Keep reviewers configured with the old Azure provider name working on current Pi versions. */
export function withCurrentPiProvider<T extends ReviewReviewerConfig>(reviewer: T): T {
  if (!usesLegacyPiAzureProvider(reviewer)) return reviewer;
  const { provider, model, sdkOptions } = reviewer;
  return {
    ...reviewer,
    ...(provider === piLegacyAzureProvider ? { provider: piAzureProvider } : {}),
    ...(model !== undefined ? { model: currentPiModel(model) } : {}),
    ...(sdkOptions?.providerProfile === piLegacyAzureProvider
      ? { sdkOptions: { ...sdkOptions, providerProfile: piAzureProvider } }
      : {}),
  };
}

export function currentPiModel(model: string): string {
  return model.startsWith(`${piLegacyAzureProvider}/`)
    ? `${piAzureProvider}${model.slice(piLegacyAzureProvider.length)}`
    : model;
}
