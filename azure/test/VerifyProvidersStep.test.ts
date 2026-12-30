/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.md in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Provider, Providers } from '@azure/arm-resources';
import { createTestActionContext, maskUserInfo, UserCancelledError, type ISubscriptionActionContext } from '@microsoft/vscode-azext-utils';
import * as assert from 'assert';
import { createResourcesClient } from '../src/clients';
import { VerifyProvidersStep } from '../src/wizard/VerifyProvidersStep';

suite('VerifyProvidersStep', () => {
    const providerName = 'Microsoft.Test';
    const pollingDelayMs = 2 * 1000;
    const progress = { report: () => { /* ignore */ } };
    const originalSetTimeout = globalThis.setTimeout;
    const originalDateNow = Date.now;

    let context: ISubscriptionActionContext;
    let providersPrototype: Providers;
    let originalProperties: PropertyDescriptorMap;

    let states: (string | undefined)[];
    let getError: Error | undefined;
    let registerError: Error | undefined;
    let registerCalls: string[];

    setup(async () => {
        context = Object.assign(await createTestActionContext(), {
            subscriptionId: '00000000-0000-0000-0000-000000000000',
            subscriptionDisplayName: 'Test Subscription',
            environment: { resourceManagerEndpointUrl: 'https://management.azure.com/' },
            credentials: { getToken: () => assert.fail('Tests must not authenticate.') },
            isCustomCloud: false,
        }) as unknown as ISubscriptionActionContext;

        states = [];
        getError = undefined;
        registerError = undefined;
        registerCalls = [];

        // Stub the SDK operations so that the step runs with a real client but never sends a request
        const client = await createResourcesClient(context);
        providersPrototype = Object.getPrototypeOf(client.providers) as Providers;
        originalProperties = Object.getOwnPropertyDescriptors(providersPrototype);
        providersPrototype.get = (): Promise<Provider> => getError ?
            Promise.reject(getError) :
            Promise.resolve({ registrationState: states.length > 1 ? states.shift() : states[0] });
        providersPrototype.register = (name: string): Promise<Provider> => {
            registerCalls.push(name);
            return registerError ? Promise.reject(registerError) : Promise.resolve({ registrationState: 'Registering' });
        };

        // Skip the polling delays and move the clock forward instead. Other timers in the extension host must keep working.
        let skippedMs = 0;
        Date.now = () => originalDateNow() + skippedMs;
        globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
            if (ms === pollingDelayMs && args.length === 0) {
                skippedMs += ms;
                ms = 0;
            }
            return originalSetTimeout(callback, ms, ...args);
        }) as typeof setTimeout;
    });

    teardown(() => {
        globalThis.setTimeout = originalSetTimeout;
        Date.now = originalDateNow;
        Object.defineProperties(providersPrototype, originalProperties);
    });

    function assertTelemetry(expected: string | undefined): void {
        assert.strictEqual(context.telemetry.properties.providerError, expected);
        assert.strictEqual(context.telemetry.properties.providerErrorV2, expected);
    }

    async function getFailFastError(): Promise<Error> {
        try {
            await new VerifyProvidersStep([providerName], { failFast: true }).execute(context, progress);
        } catch (error) {
            assert.ok(error instanceof Error);
            return error;
        }
        assert.fail('Expected the step to throw.');
    }

    for (const failFast of [undefined, false, true]) {
        suite(`failFast: ${failFast}`, () => {
            const options = failFast === undefined ? undefined : { failFast };

            test('does not register a provider that is already registered', async () => {
                states = ['Registered'];
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assert.deepStrictEqual(registerCalls, []);
                assertTelemetry(undefined);
            });

            test('registers a provider', async () => {
                states = ['NotRegistered', 'Registering', 'Registered'];
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assert.deepStrictEqual(registerCalls, [providerName]);
                assertTelemetry(undefined);
            });

            test('continues if the provider is still registering after the maximum wait', async () => {
                states = ['NotRegistered', 'Registering'];
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assert.deepStrictEqual(registerCalls, [providerName]);
                assertTelemetry(undefined);
            });
        });
    }

    for (const options of [undefined, { failFast: false }]) {
        suite(`failures with options: ${JSON.stringify(options)}`, () => {
            test('swallows a register error and records telemetry', async () => {
                states = ['NotRegistered'];
                registerError = new Error('AuthorizationFailed');
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assertTelemetry('AuthorizationFailed');
                assert.deepStrictEqual(context.valuesToMask, []);
            });

            test('still registers a provider that is already registering', async () => {
                states = ['Registering', 'Registered'];
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assert.deepStrictEqual(registerCalls, [providerName]);
            });

            test('swallows a get error and records telemetry', async () => {
                getError = new Error('Service unavailable');
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assertTelemetry('Service unavailable');
            });

            test('records telemetry for a cancellation', async () => {
                getError = new UserCancelledError();
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assertTelemetry(getError.message);
            });

            test('continues without telemetry if the provider ends in another state', async () => {
                states = ['NotRegistered', 'Unregistered'];
                await new VerifyProvidersStep([providerName], options).execute(context, progress);
                assertTelemetry(undefined);
            });
        });
    }

    suite('failures with failFast', () => {
        test('throws a register error', async () => {
            states = ['NotRegistered'];
            registerError = new Error('AuthorizationFailed');
            const error = await getFailFastError();
            assert.strictEqual(error.message, 'Failed to register resource provider "Microsoft.Test" for subscription "Test Subscription": AuthorizationFailed');
            assert.strictEqual(error.cause, registerError);
            assertTelemetry('AuthorizationFailed');
        });

        test('masks the subscription name in telemetry', async () => {
            getError = new Error('Service unavailable');
            const error = await getFailFastError();
            assert.strictEqual(
                maskUserInfo(error.message, context.valuesToMask),
                'Failed to register resource provider "Microsoft.Test" for subscription "---": Service unavailable');
        });

        test('throws a get error', async () => {
            getError = new Error('Service unavailable');
            const error = await getFailFastError();
            assert.match(error.message, /"Microsoft\.Test".*"Test Subscription".*Service unavailable/);
            assert.strictEqual(error.cause, getError);
            assertTelemetry('Service unavailable');
        });

        test('does not wrap a cancellation or record it as a provider error', async () => {
            getError = new UserCancelledError();
            assert.strictEqual(await getFailFastError(), getError);
            assertTelemetry(undefined);
        });

        test('does not register again if the provider is already registering', async () => {
            states = ['Registering', 'Registered'];
            registerError = new Error('AuthorizationFailed');
            await new VerifyProvidersStep([providerName], { failFast: true }).execute(context, progress);
            assert.deepStrictEqual(registerCalls, []);
            assertTelemetry(undefined);
        });

        for (const state of ['NotRegistered', 'Unregistering', 'Unregistered', undefined]) {
            test(`throws if the provider ends in state: ${state}`, async () => {
                states = ['NotRegistered', state];
                const error = await getFailFastError();
                assert.match(error.message, new RegExp(`"Microsoft\\.Test".*"Test Subscription".*"${state ?? 'Unknown'}"`));
                assert.ok(error.cause instanceof Error);
                assertTelemetry(error.cause.message);
            });
        }

        test('throws if only one of several providers fails', async () => {
            states = ['Registered', 'NotRegistered'];
            registerError = new Error('AuthorizationFailed');
            await assert.rejects(
                new VerifyProvidersStep(['Microsoft.Good', 'Microsoft.Bad'], { failFast: true }).execute(context, progress),
                /"Microsoft\.Bad"/);
            assert.deepStrictEqual(registerCalls, ['Microsoft.Bad']);
        });

        test('stops polling another provider after the step has failed', async () => {
            let slowGetCalls = 0;
            let rejectBadGet: (error: Error) => void;
            const badGet = new Promise<Provider>((_, reject) => { rejectBadGet = reject; });
            providersPrototype.get = (name: string): Promise<Provider> => {
                if (name === 'Microsoft.Bad') {
                    return badGet;
                }
                if (++slowGetCalls === 2) {
                    rejectBadGet(new Error('Service unavailable'));
                }
                return Promise.resolve({ registrationState: 'Registering' });
            };

            await assert.rejects(
                new VerifyProvidersStep(['Microsoft.Bad', 'Microsoft.Slow'], { failFast: true }).execute(context, progress),
                /"Microsoft\.Bad"/);
            await new Promise(resolve => originalSetTimeout(resolve, 100));
            assert.strictEqual(slowGetCalls, 2);
        });

        for (const lateResult of [{ registrationState: 'NotRegistered' }, new Error('Late error')]) {
            test(`ignores another provider after the step has failed: ${lateResult instanceof Error ? 'error' : 'not registered'}`, async () => {
                let finishSlowGet: () => void;
                const slowGet = new Promise<Provider>((resolve, reject) => {
                    finishSlowGet = () => lateResult instanceof Error ? reject(lateResult) : resolve(lateResult);
                });
                providersPrototype.get = (name: string): Promise<Provider> => name === 'Microsoft.Slow' ? slowGet : Promise.reject(new Error('Service unavailable'));

                await assert.rejects(
                    new VerifyProvidersStep(['Microsoft.Bad', 'Microsoft.Slow'], { failFast: true }).execute(context, progress),
                    /"Microsoft\.Bad"/);
                finishSlowGet!();
                await new Promise(resolve => originalSetTimeout(resolve, 10));
                assert.deepStrictEqual(registerCalls, []);
                assertTelemetry('Service unavailable');
            });
        }
    });
});
