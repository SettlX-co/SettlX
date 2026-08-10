import { faker } from '@faker-js/faker';

export interface FakeClient {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  companyName: string;
  country: string;
}

export class DataFactory {
  static createClient(countryCode: string = 'US'): FakeClient {
    // Generate country-specific data if needed
    const firstName = faker.person.firstName();
    const lastName = faker.person.lastName();
    
    return {
      id: faker.string.uuid(),
      firstName,
      lastName,
      email: faker.internet.email({ firstName, lastName }),
      companyName: faker.company.name(),
      country: countryCode,
    };
  }

  static createDealContext(amountOverride?: string) {
    return {
      reference: `SIM-${faker.string.alphanumeric(8).toUpperCase()}`,
      amount: amountOverride ?? faker.finance.amount({ min: 1000, max: 50000, dec: 2 }),
    };
  }
}
