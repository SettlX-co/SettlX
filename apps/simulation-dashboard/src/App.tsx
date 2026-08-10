import { useState, useEffect } from 'react'
import './App.css'

interface ScenarioMeta {
  key: string
  label: string
  description: string
}

interface DelayProfileMeta {
  key: string
  label: string
  description: string
}

interface Meta {
  scenarios: ScenarioMeta[]
  currencies: string[]
  productTypes: string[]
  incoterms: string[]
  delayProfiles: DelayProfileMeta[]
}

const DEFAULT_FORM = {
  scenario: 'milestone-happy-path',
  buyerCountry: 'FR',
  sellerCountry: 'US',
  amount: '',
  fundingCurrency: 'EURC',
  payoutCurrency: 'USDC',
  feeBps: '200',
  productType: '',
  incoterm: '',
  destinationPort: '',
  delayProfile: 'fast',
}

function formatEta(ms: number): string {
  if (ms <= 0) return 'now'
  const mins = Math.round(ms / 60000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ${mins % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

function App() {
  const [simulations, setSimulations] = useState<any[]>([])
  const [meta, setMeta] = useState<Meta | null>(null)
  const [form, setForm] = useState(DEFAULT_FORM)
  const [formError, setFormError] = useState<string | null>(null)

  const fetchSimulations = async () => {
    try {
      const res = await fetch('http://localhost:3001/simulations')
      if (res.ok) {
        setSimulations(await res.json())
      }
    } catch (e) {
      console.error('Simulation engine is offline.')
    }
  }

  const fetchMeta = async () => {
    try {
      const res = await fetch('http://localhost:3001/meta')
      if (res.ok) setMeta(await res.json())
    } catch (e) {
      console.error('Simulation engine is offline.')
    }
  }

  useEffect(() => {
    fetchSimulations()
    fetchMeta()
    const interval = setInterval(fetchSimulations, 1000)
    return () => clearInterval(interval)
  }, [])

  const updateField = (field: keyof typeof DEFAULT_FORM) => (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) => setForm(f => ({ ...f, [field]: e.target.value }))

  const runCustomScenario = async () => {
    setFormError(null)
    const buyerCountry = form.buyerCountry.trim().toUpperCase()
    const sellerCountry = form.sellerCountry.trim().toUpperCase()
    if (!/^[A-Z]{2}$/.test(buyerCountry) || !/^[A-Z]{2}$/.test(sellerCountry)) {
      setFormError('Buyer/seller country must be a 2-letter ISO code (e.g. FR, US, SN).')
      return
    }
    const destinationPort = form.destinationPort.trim().toUpperCase()
    if (destinationPort && !/^[A-Z]{5}$/.test(destinationPort)) {
      setFormError('Destination port must be a 5-letter UN/LOCODE (e.g. SNDKR), or left blank.')
      return
    }

    const params: Record<string, unknown> = {
      buyerCountry,
      sellerCountry,
      fundingCurrency: form.fundingCurrency,
      payoutCurrency: form.payoutCurrency,
      feeBps: Number(form.feeBps) || 200,
    }
    if (form.amount.trim()) params.amount = form.amount.trim()
    if (form.productType) params.productType = form.productType
    if (form.incoterm) params.incoterm = form.incoterm
    if (destinationPort) params.destinationPort = destinationPort

    await fetch('http://localhost:3001/simulations/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: form.scenario, params, delayProfile: form.delayProfile }),
    })
    fetchSimulations()
  }

  const scenarios = meta?.scenarios ?? []
  const currencies = meta?.currencies ?? ['USDC', 'EURC']
  const productTypes = meta?.productTypes ?? []
  const incoterms = meta?.incoterms ?? []
  const delayProfiles = meta?.delayProfiles ?? []
  const selectedScenario = scenarios.find(s => s.key === form.scenario)
  const selectedDelayProfile = delayProfiles.find(p => p.key === form.delayProfile)

  return (
    <div className="app-container">
      <header>
        <h1>SettlX Simulation Dashboard</h1>
        <p>Monitor end-to-end simulated trades and Stellar testnet activity.</p>
      </header>
      <main>
        <section className="controls test-creator">
          <h2>Test Creator</h2>
          <div className="form-grid">
            <label>
              Scenario
              <select value={form.scenario} onChange={updateField('scenario')}>
                {scenarios.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </label>
            <label>
              Buyer country
              <input type="text" maxLength={2} placeholder="FR" value={form.buyerCountry} onChange={updateField('buyerCountry')} />
            </label>
            <label>
              Seller country
              <input type="text" maxLength={2} placeholder="US" value={form.sellerCountry} onChange={updateField('sellerCountry')} />
            </label>
            <label>
              Amount (blank = random)
              <input type="text" placeholder="e.g. 12000.00" value={form.amount} onChange={updateField('amount')} />
            </label>
            <label>
              Funding currency
              <select value={form.fundingCurrency} onChange={updateField('fundingCurrency')}>
                {currencies.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label>
              Payout currency
              <select value={form.payoutCurrency} onChange={updateField('payoutCurrency')}>
                {currencies.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label>
              Product type (optional)
              <select value={form.productType} onChange={updateField('productType')}>
                <option value="">—</option>
                {productTypes.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            </label>
            <label>
              Incoterm (optional)
              <select value={form.incoterm} onChange={updateField('incoterm')}>
                <option value="">—</option>
                {incoterms.map(i => <option key={i} value={i}>{i}</option>)}
              </select>
            </label>
            <label>
              Destination port (optional, UN/LOCODE)
              <input type="text" maxLength={5} placeholder="SNDKR" value={form.destinationPort} onChange={updateField('destinationPort')} />
            </label>
            <label>
              Fee (bps)
              <input type="number" min={0} max={10000} value={form.feeBps} onChange={updateField('feeBps')} />
            </label>
            <label>
              Timing
              <select value={form.delayProfile} onChange={updateField('delayProfile')}>
                {delayProfiles.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
              </select>
            </label>
          </div>
          {selectedScenario && <p className="scenario-description">{selectedScenario.description}</p>}
          {selectedDelayProfile && <p className="scenario-description">{selectedDelayProfile.description}</p>}
          {formError && <p className="form-error">{formError}</p>}
          <button className="run-button" onClick={runCustomScenario}>Run scenario</button>
        </section>

        <section className="dashboard">
          <h2>Active Simulations ({simulations.length})</h2>
          <div className="grid">
            {simulations.map(sim => (
              <div key={sim.id} className="card">
                <h3>{sim.reference} <span className={`badge ${sim.state.toLowerCase()}`}>{sim.state}</span></h3>
                <p className="scenario">Scenario: <strong>{sim.scenario}</strong> · Timing: <strong>{sim.delayProfile}</strong></p>
                {sim.status === 'pending' && sim.nextRunAt > Date.now() && (
                  <p className="eta">Next step in {formatEta(sim.nextRunAt - Date.now())} — background wait, safe to close this tab.</p>
                )}
                <div className="parties">
                  <div>
                    <strong>Buyer (EURC)</strong><br />
                    {sim.buyer.companyName}<br />
                    <small>{sim.buyer.country}</small>
                  </div>
                  <div>
                    <strong>Seller (USDC)</strong><br />
                    {sim.seller.companyName}<br />
                    <small>{sim.seller.country}</small>
                  </div>
                </div>
                <div className="logs">
                  {sim.logs.map((log: string, i: number) => (
                    <div key={i}>{log}</div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  )
}

export default App
