import { it, expect } from 'vitest'
import { run as examinations } from '../services/examinations/scenario.ts'
import { run as results } from '../services/results/scenario.ts'
import { createHmac, randomUUID } from 'node:crypto'
import { demoToken } from '../packages/runtime.ts'

const live = it.runIf(process.env.LIVE_TESTS === '1')
for(const scenario of [2,4]) live('exam scenario '+scenario,async()=>{
  expect((await examinations(scenario,'integration')).candidates).toBeGreaterThan(0)
},240000)
for(const scenario of [7,10]) live('results scenario '+scenario,async()=>{
  expect((await results(scenario,'integration')).exam).toBeTruthy()
},180000)
live('vendor failures and signed department acknowledgements',async()=>{
  const headers = {'content-type':'application/json',authorization:'Bearer '+demoToken('operator','operator')}
  for(const [name,port] of [['sms',4203],['whatsapp',4204],['department',4205]] as const){
    const base='http://'+name+':'+port
    const message={id:randomUUID(),recipient:'department-7',revision:1}
    const body=JSON.stringify(message)
    const signed={...headers,'x-department-signature':createHmac('sha256',process.env.DEPARTMENT_SECRET!).update(body).digest('hex')}
    const settings=(offline:boolean,dropEvery:number,delayMs:number)=>fetch(base+'/faults',{method:'PUT',headers,body:JSON.stringify({offline,dropEvery,delayMs})})
    const send=()=>fetch(base+'/deliveries',{method:'POST',headers:signed,body})
    try{
      expect((await settings(true,0,0)).status).toBe(200)
      expect((await send()).status).toBe(503)
      expect((await settings(false,1,10000)).status).toBe(200)
      if(name==='department') expect((await fetch(base+'/deliveries',{method:'POST',headers,body})).status).toBe(401)
      expect((await send()).status).toBe(202)
      expect((await send()).status).toBe(202)
      expect((await (await fetch(base+'/deliveries/'+message.id,{headers})).json()).state).toBe('pending')
    } finally {await settings(false,0,0)}
  }
})
