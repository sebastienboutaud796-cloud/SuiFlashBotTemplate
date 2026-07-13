/**
 * Tests for the Simple Navi Protocol Flashloan Example
 */

import { executeNaviFlashloan } from '../examples/simpleNaviFlashloan';
import { NAVISDKClient } from 'navi-sdk';
import { flashloan, repayFlashLoan } from 'navi-sdk/dist/libs/PTB';
import { SuiClient } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

// Mock the dependencies with factories so jest never loads the real SDKs
// (navi-sdk pulls in ESM-only transitive dependencies jest cannot parse).
jest.mock('navi-sdk', () => ({
  NAVISDKClient: jest.fn()
}));
jest.mock('navi-sdk/dist/libs/PTB', () => ({
  flashloan: jest.fn(),
  repayFlashLoan: jest.fn()
}));
jest.mock('navi-sdk/dist/address', () => ({
  pool: {
    nUSDC: {
      name: 'nUSDC',
      assetId: 10,
      poolId: '0xa3582097b4c57630046c0c49a88bfc6b202a3ec0a9db5597c31765f7563755a8',
      type: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
      reserveObjectId: '0x4c8a2c72a22ae8da803a8519798d312c86e74a9e0d6ec0eec2bfcf7e4b3fef5e',
      borrowBalanceParentId: '0xb0b0c7470e96cabbb4f1e8d06bef2fbea65f4dbac52afae8635d9286b1ea9a09',
      supplyBalanceParentId: '0x08b5ce8574ac3bc9327e66ad5decd34d07ee798f724ad01058e8855ac9acb605',
      rewardFundId: ''
    }
  }
}));
jest.mock('@mysten/sui/client');
jest.mock('@mysten/sui/transactions');
jest.mock('@mysten/sui/keypairs/ed25519');
jest.mock('../utils/logger', () => ({
  Logger: {
    getInstance: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn()
    })
  }
}));

// Mock environment variables
process.env.SUI_NETWORK = 'testnet';
process.env.SUI_RPC_URL = 'https://fullnode.testnet.sui.io:443';
process.env.SUI_MNEMONIC = 'test test test test test test test test test test test test';

describe('Simple Navi Flashloan Example', () => {
  // Setup mocks before each test
  beforeEach(() => {
    // Reset all mocks
    jest.clearAllMocks();

    // Mock NAVISDKClient
    (NAVISDKClient as jest.Mock).mockImplementation(() => ({
      accounts: [
        {
          address: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
          keypair: {} // This will be cast to Ed25519Keypair in the code
        }
      ]
    }));

    // Mock flashloan function
    (flashloan as jest.Mock).mockImplementation(() => [
      { kind: 'Result', index: 0 }, // borrowedBalance
      { kind: 'Result', index: 1 }  // receipt
    ]);

    // Mock repayFlashLoan function
    (repayFlashLoan as jest.Mock).mockImplementation(() => [
      { kind: 'Result', index: 2 }  // remainingBalance
    ]);

    // Mock Transaction
    (Transaction as unknown as jest.Mock).mockImplementation(() => ({
      setSender: jest.fn(),
      setGasBudget: jest.fn(),
      build: jest.fn().mockResolvedValue({})
    }));

    // Mock SuiClient
    (SuiClient as unknown as jest.Mock).mockImplementation(() => ({
      signAndExecuteTransaction: jest.fn().mockResolvedValue({
        digest: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        effects: {
          status: { status: 'success' }
        }
      })
    }));
  });

  test('should execute a flashloan successfully', async () => {
    // Execute the flashloan
    const result = await executeNaviFlashloan();

    // Verify that the NAVISDKClient was initialized correctly
    expect(NAVISDKClient).toHaveBeenCalledWith({
      networkType: 'testnet',
      mnemonic: 'test test test test test test test test test test test test'
    });

    // Verify that the flashloan function was called
    expect(flashloan).toHaveBeenCalled();

    // Verify that the repayFlashLoan function was called
    expect(repayFlashLoan).toHaveBeenCalled();

    // Verify that the transaction was executed
    expect(result).toBeDefined();
    expect(result!.digest).toBe('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
    expect(result!.effects?.status?.status).toBe('success');
  });

  test('should handle errors gracefully', async () => {
    // Mock the SuiClient to throw an error
    (SuiClient as unknown as jest.Mock).mockImplementation(() => ({
      signAndExecuteTransaction: jest.fn().mockRejectedValue(
        new Error('Transaction execution failed')
      )
    }));

    // Execute the flashloan and expect it to throw
    await expect(executeNaviFlashloan()).rejects.toThrow('Transaction execution failed');
  });
});
