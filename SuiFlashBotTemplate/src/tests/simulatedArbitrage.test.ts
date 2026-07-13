/**
 * simulatedArbitrage.test.ts
 * 
 * Unit tests for the simulated arbitrage functionality
 */

import { MockDatabase } from "../database/MockDatabase";

// Mock the logger to prevent console output during tests
jest.mock("../utils/logger", () => ({
  Logger: {
    getInstance: jest.fn().mockReturnValue({
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    })
  }
}));

describe("Simulated Arbitrage", () => {
  let mockDb: MockDatabase;
  
  beforeEach(() => {
    mockDb = new MockDatabase();
  });
  
  test("MockDatabase should initialize correctly", async () => {
    await mockDb.connect();
    expect(mockDb).toBeDefined();
  });
  
  test("MockDatabase should store and retrieve arbitrage opportunities", async () => {
    await mockDb.connect();
    
    const testOpportunity = {
      fromToken: "SUI",
      toToken: "USDC",
      amount: 1000,
      profit: 5.25,
      profitPercentage: 0.525,
      route: "DEX_A -> DEX_B",
      timestamp: new Date().toISOString()
    };
    
    await mockDb.addArbitrageOpportunity(testOpportunity);
    
    const opportunities = await mockDb.getMockData("arbitrageOpportunities");
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0].fromToken).toBe("SUI");
    expect(opportunities[0].toToken).toBe("USDC");
    expect(opportunities[0].profit).toBe(5.25);
  });
  
  test("MockDatabase should handle token queries", async () => {
    await mockDb.connect();
    
    const suiToken = await mockDb.getTokenBySymbol("SUI");
    expect(suiToken).toBeDefined();
    expect(suiToken.symbol).toBe("SUI");
    
    const usdcToken = await mockDb.getTokenBySymbol("USDC");
    expect(usdcToken).toBeDefined();
    expect(usdcToken.symbol).toBe("USDC");
    
    const nonExistentToken = await mockDb.getTokenBySymbol("NONEXISTENT");
    expect(nonExistentToken).toBeNull();
  });
  
  test("MockDatabase should handle pool queries", async () => {
    await mockDb.connect();
    
    const tokenPairs = await mockDb.getTokenPairs();
    expect(tokenPairs).toBeDefined();
    expect(tokenPairs.length).toBeGreaterThan(0);
    
    // Check if SUI-USDC pair exists
    const suiUsdcPair = tokenPairs.find(
      pair => 
        (pair.tokenA.includes("sui") && pair.tokenB.includes("coin")) || 
        (pair.tokenB.includes("sui") && pair.tokenA.includes("coin"))
    );
    
    expect(suiUsdcPair).toBeDefined();
  });
  
  afterEach(async () => {
    await mockDb.disconnect();
  });
});
