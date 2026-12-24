/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { AzureWizardExecuteStep, IParsedError, ISubscriptionActionContext, maskUserInfo, parseError } from '@microsoft/vscode-azext-utils';
import { l10n, Progress } from 'vscode';
import * as types from '../../index';
import { createResourcesClient } from '../clients';
import { delay } from '../utils/delay';

export class VerifyProvidersStep<T extends ISubscriptionActionContext> extends AzureWizardExecuteStep<T> implements types.VerifyProvidersStep<T> {
    public priority: number = 90;
    private _providers: string[];
    private _failFast: boolean;

    public constructor(providers: string[], options?: types.VerifyProvidersStepOptions) {
        super();
        this._providers = providers;
        this._failFast = !!options?.failFast;
    }

    public async execute(context: T, progress: Progress<{ message?: string; increment?: number }>): Promise<void> {
        progress.report({ message: l10n.t('Registering Providers...') });

        const client = await createResourcesClient(context);
        let hasFailedFast: boolean = false;
        await Promise.all(this._providers.map(async providerName => {
            try {
                let provider = await client.providers.get(providerName);
                if (hasFailedFast) {
                    // The wizard already stopped because of another provider, so don't continue with this one
                    return;
                }

                if (provider.registrationState?.toLowerCase() !== 'registered') {
                    // Don't let a redundant register call fail the wizard if registration is already underway
                    if (!this._failFast || provider.registrationState?.toLowerCase() !== 'registering') {
                        await client.providers.register(providerName);
                    }

                    // The register call doesn't actually wait for register to finish, so we will poll for state
                    // Also, creating a resource seems to work even if it's in the 'registering' state (which can last several minutes), so we won't wait longer than 30 seconds
                    const maxTime: number = Date.now() + 30 * 1000;
                    do {
                        await delay(2 * 1000);
                        if (hasFailedFast) {
                            return;
                        }
                        provider = await client.providers.get(providerName);
                    } while (provider.registrationState?.toLowerCase() === 'registering' && Date.now() < maxTime);

                    if (this._failFast && !/^(registered|registering)$/i.test(provider.registrationState ?? '')) {
                        throw new Error(l10n.t('The registration state is "{0}". Register the provider and try again.', provider.registrationState ?? 'Unknown'));
                    }
                }
            } catch (error) {
                // By default, ignore and continue with wizard. An error here would likely be confusing and un-actionable
                const perror: IParsedError = parseError(error);
                if (this._failFast) {
                    // Only record the failure that stops the wizard, and don't record a cancellation as a provider error
                    if (hasFailedFast || perror.isUserCancelledError) {
                        hasFailedFast = true;
                        throw error;
                    }
                    hasFailedFast = true;
                }

                const maskedErrorMessage: string = maskUserInfo(perror.message, []);

                /**
                 * @param providerError
                 * @deprecated
                 * Continue to emit telemetry for clients who are still using this property. You should suppress this property if you need to migrate to the new replacement.
                 *
                 * @param providerErrorV2
                 * A duplicate replacement of the `providerError` telemetry property.
                 */
                context.telemetry.properties.providerError = maskedErrorMessage;
                context.telemetry.properties.providerErrorV2 = maskedErrorMessage;

                if (this._failFast) {
                    // The error shown to the user includes the subscription name, so keep it out of telemetry
                    context.valuesToMask.push(context.subscriptionDisplayName);
                    throw new Error(l10n.t('Failed to register resource provider "{0}" for subscription "{1}": {2}', providerName, context.subscriptionDisplayName, perror.message), { cause: error });
                }
            }
        }));
    }

    public shouldExecute(_context: T): boolean {
        return true;
    }
}
