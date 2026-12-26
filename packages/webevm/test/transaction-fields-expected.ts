/** The assertions on helpers/transaction-fields.ts, the same for every engine. */
import {expect} from '@playwright/test';

const TYPES = {
	legacy: '0x0',
	beforeEip155: '0x0',
	accessList: '0x1',
	feeMarket: '0x2',
	creation: '0x2',
	setCode: '0x4',
	impersonated: '0x2',
};

export function assertTransactionFields(c: Record<string, any>) {
	const chainId = c.mined.feeMarket.answer.chainId;
	for (const [name, type] of Object.entries(TYPES)) {
		for (const when of ['waiting', 'mined']) {
			const {answer, same} = c[when][name];
			expect(same, `${name}, ${when}`).toBe(true);
			expect(answer.type).toBe(type);
			for (const field of ['r', 's', 'v'])
				expect(answer[field], `${field} of ${name}`).toMatch(
					/^0x(0|[1-9a-f][0-9a-f]*)$/,
				);
			// ethers 6.0 to 6.6 throws on an answer with both.
			expect(answer).not.toHaveProperty('yParity');
			// A legacy one has no list, and a chain only if it signed for one.
			if (type === '0x0') {
				expect(answer).not.toHaveProperty('accessList');
			} else {
				expect(['0x0', '0x1']).toContain(answer.v);
				expect(answer.accessList).toHaveLength(
					['accessList', 'feeMarket'].includes(name) ? 1 : 0,
				);
			}
			expect(answer.chainId).toBe(
				name === 'beforeEip155' ? undefined : chainId,
			);
			expect('authorizationList' in answer).toBe(name === 'setCode');
		}
		// The most it may pay, then what it paid.
		const {waiting, mined} = c;
		expect(waiting[name].answer.gasPrice).toBe(
			waiting[name].answer.maxFeePerGas ?? mined[name].answer.gasPrice,
		);
		expect(mined[name].answer.gasPrice).toBe(c.effective[name]);
	}
	expect(c.mined.feeMarket.answer.gasPrice).not.toBe(
		c.waiting.feeMarket.answer.gasPrice,
	);
	expect(c.mined.setCode.answer.authorizationList[0]).toMatchObject({
		chainId,
		nonce: '0x4d',
	});
	expect(c.mined.impersonated.answer).toMatchObject({r: '0x888', s: '0x1'});
	// A block says of each what the lookup by hash says.
	expect(c.inBlock).toEqual(
		Object.keys(TYPES).map((name) => c.mined[name].answer),
	);
	expect(c.saved.length).toBeGreaterThan(2);
	for (const one of c.saved) expect(one).toEqual({same: true, paid: true});
}
