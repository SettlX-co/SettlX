settlx/
├── LICENSE
├── package.json                 # workspace root
├── pnpm-workspace.yaml
├── turbo.json
├── tsconfig.base.json
├── .gitignore
├── .env.example
├── .nvmrc
├── README.md
├── docs/
│   ├── 00-overview.md
│   ├── 01-architecture.md
│   ├── 02-moscow-requirements.md
│   ├── 03-domain-model.md
│   ├── 04-deal-state-machine.md
│   ├── 05-api-specification.md
├── apps/
│   ├── web/                      # Next.js buyer/seller portal
│   ├── inspector-app/            # React Native (Expo)
│   └── partner-console/          # Next.js bank/trader signing UI
├── services/
│   ├── deal-engine/              # state machine + conditions (the spine)
│   ├── settlement/               # Stellar SDK + multisig + path payments
│   ├── compliance/               # KYC/KYB, Travel Rule, sanctions
│   ├── document-vault/           # encrypted storage + hash anchoring
│   ├── inspection-gateway/       # Vallis/Outspection adapters
│   └── audit/                    # hash-chained ledger
├── packages/
│   ├── shared/                   # types, errors, utils (depended on by everything)
│   ├── sdk/                      # typed API client (generated from openapi)
│   ├── rails/                    # chain/stablecoin abstraction
│   └── config/                   # shared tsconfig/eslint/jest presets
├── contracts/                    # Rust/Soroban — separate Cargo workspace
│   ├── Cargo.toml
│   └── escrow/
├── openapi/
│   └── settlx.v1.yaml
└── infra/                        # Terraform, k8s, CI