import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import Stripe from "stripe";
import { vi } from "vitest";
import { ConvexClientUnified } from "../../src/convex-unified-client";
import { Database } from "../../src/database";
import { DatabaseTestLayer } from "../../src/database-test";
import { createServer } from "../../src/test";

const WEBHOOK_SECRET = "whsec_test";
const SERVER_PRICE = "price_server_advanced";
const USER_PRICE = "price_user_pro";

const mocks = vi.hoisted(() => {
	process.env.STRIPE_SECRET_KEY = "sk_test_unused";
	process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
	process.env.STRIPE_ADVANCED_PLAN_PRICE_ID = "price_server_advanced";
	process.env.STRIPE_USER_PRO_PRICE_ID = "price_user_pro";
	return { subscriptions: [] as unknown[] };
});

vi.mock("stripe", async (importOriginal) => {
	const { default: RealStripe } = await importOriginal<{
		default: typeof Stripe;
	}>();
	return {
		default: class extends RealStripe {
			constructor(...args: ConstructorParameters<typeof RealStripe>) {
				super(...args);
				this.subscriptions.list = (async () => ({
					data: mocks.subscriptions,
				})) as never;
			}
		},
	};
});

function subscription(
	priceId: string,
	metadata: Record<string, string> = {},
	status: Stripe.Subscription.Status = "active",
) {
	return {
		id: "sub_test",
		status,
		metadata,
		items: { data: [{ price: { id: priceId } }] },
		cancel_at_period_end: false,
		cancel_at: null,
		trial_end: null,
	};
}

const deliver = (type: string, customer: string) =>
	Effect.gen(function* () {
		const payload = JSON.stringify({
			id: "evt_test",
			object: "event",
			type,
			data: { object: { id: "in_test", customer } },
		});
		const signature = yield* Effect.promise(() =>
			Stripe.webhooks.generateTestHeaderStringAsync({
				payload,
				secret: WEBHOOK_SECRET,
			}),
		);
		const client = yield* ConvexClientUnified;
		return yield* client.use((convex, { internal }) =>
			convex.action(
				internal.authenticated.stripe_actions.handleStripeWebhook as never,
				{ payload, signature } as never,
			),
		);
	});

const planAfterEvent = (subscriptions: unknown[]) =>
	Effect.gen(function* () {
		const database = yield* Database;
		const server = yield* createServer();
		const customer = `cus_${server.discordId}`;
		yield* database.private.server_preferences.upsertServerPreferences({
			serverId: server.discordId,
			stripeCustomerId: customer,
			stripeSubscriptionId: "sub_test",
			plan: "ADVANCED",
		});
		mocks.subscriptions = subscriptions;
		yield* deliver("customer.subscription.updated", customer);
		const preferences =
			yield* database.private.server_preferences.getServerPreferencesByServerId(
				{ serverId: server.discordId },
			);
		return {
			plan: preferences?.plan,
			subscriptionId: preferences?.stripeSubscriptionId,
		};
	});

describe("handleStripeWebhook", () => {
	for (const status of [
		"canceled",
		"unpaid",
		"paused",
		"incomplete",
		"incomplete_expired",
	] as const) {
		it.scoped(`moves the server to FREE when its plan is ${status}`, () =>
			Effect.gen(function* () {
				expect(
					yield* planAfterEvent([subscription(SERVER_PRICE, {}, status)]),
				).toEqual({ plan: "FREE", subscriptionId: undefined });
			}).pipe(Effect.provide(DatabaseTestLayer)),
		);
	}

	for (const status of ["active", "trialing", "past_due"] as const) {
		it.scoped(`keeps the server's plan while it is ${status}`, () =>
			Effect.gen(function* () {
				expect(
					yield* planAfterEvent([subscription(SERVER_PRICE, {}, status)]),
				).toEqual({ plan: "ADVANCED", subscriptionId: "sub_test" });
			}).pipe(Effect.provide(DatabaseTestLayer)),
		);
	}

	it.scoped("keeps the paid plan when a newer checkout was abandoned", () =>
		Effect.gen(function* () {
			const abandoned = {
				...subscription(SERVER_PRICE, {}, "incomplete_expired"),
				id: "sub_abandoned",
			};
			expect(
				yield* planAfterEvent([abandoned, subscription(SERVER_PRICE)]),
			).toEqual({ plan: "ADVANCED", subscriptionId: "sub_test" });
		}).pipe(Effect.provide(DatabaseTestLayer)),
	);

	it.scoped("keeps the plan until the end of a period already paid for", () =>
		Effect.gen(function* () {
			expect(
				yield* planAfterEvent([
					{ ...subscription(SERVER_PRICE), cancel_at_period_end: true },
				]),
			).toEqual({ plan: "ADVANCED", subscriptionId: "sub_test" });
		}).pipe(Effect.provide(DatabaseTestLayer)),
	);

	it.scoped("accepts user plan events, which have no server", () =>
		Effect.gen(function* () {
			for (const sub of [
				subscription(USER_PRICE),
				subscription("price_retired_user_plan", { userId: "user_1" }),
			]) {
				mocks.subscriptions = [sub];
				expect(yield* deliver("invoice.paid", "cus_user")).toEqual({
					success: true,
				});
			}
		}).pipe(Effect.provide(DatabaseTestLayer)),
	);

	it.scoped("updates the plan of the server that paid", () =>
		Effect.gen(function* () {
			const database = yield* Database;
			const server = yield* createServer();
			yield* database.private.server_preferences.upsertServerPreferences({
				serverId: server.discordId,
				stripeCustomerId: "cus_server",
				plan: "FREE",
			});
			mocks.subscriptions = [subscription(SERVER_PRICE)];

			yield* deliver("invoice.paid", "cus_server");

			const preferences =
				yield* database.private.server_preferences.getServerPreferencesByServerId(
					{ serverId: server.discordId },
				);
			expect(preferences?.plan).toBe("ADVANCED");
			expect(preferences?.stripeSubscriptionId).toBe("sub_test");
		}).pipe(Effect.provide(DatabaseTestLayer)),
	);

	it.scoped("still fails when a paid server plan has no linked server", () =>
		Effect.gen(function* () {
			mocks.subscriptions = [subscription(SERVER_PRICE)];
			const error = yield* Effect.flip(deliver("invoice.paid", "cus_unlinked"));
			expect(String(error.cause)).toContain("Server preferences not found");
		}).pipe(Effect.provide(DatabaseTestLayer)),
	);
});
