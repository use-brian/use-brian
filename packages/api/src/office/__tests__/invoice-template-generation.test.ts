import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { compileOfficeTemplate } from '@use-brian/core/office/templates/compiler.js'
import { inferOfficeTemplateRouting } from '@use-brian/core/office/templates/routing.js'
import { spreadsheetFixture } from '../../../../office-model/src/__tests__/fixtures.js'
import { templateBundle } from '../../../../core/src/office/__tests__/fixtures.js'
import { exportOfficeSpreadsheet, importOfficeSpreadsheet } from '@use-brian/core/office/xlsx/index.js'
import { generateSpreadsheetFromTemplate } from '../spreadsheet-generation.js'
import { recalculateSpreadsheet, type SpreadsheetCell } from '@use-brian/office-model'

function fixture() {
  const snapshot=spreadsheetFixture(), sheet=snapshot.worksheets[0]!
  const cell=(address:string,value:SpreadsheetCell['value'],formula?:string):SpreadsheetCell=>({id:randomUUID(),address,value,valueType:typeof value==='number'?'number':'string',...(formula?{formula,value:null,valueType:'number'}:{}),style:{},locked:false})
  sheet.cells=[cell('A1','Example Studio'),cell('A3','{{CUSTOMER}}'),cell('A4','{{ADDRESS}}'),cell('A5','{{INVOICE_DATE}}'),cell('B7','{{SERVICE}}'),cell('C7','{{SERVICE_QTY}}'),cell('D7','{{SERVICE_PRICE}}'),cell('E7',null,'IFERROR(C7*D7,"")'),cell('B8','{{HARDWARE}}'),cell('C8','{{HARDWARE_QTY}}'),cell('D8','{{HARDWARE_PRICE}}'),cell('E8',null,'IFERROR(C8*D8,"")'),cell('E10',null,'SUM(E7:E8)'),cell('A12',null,'IF(Setup!A1="","",Setup!A1)'),cell('A13',null,'IF(Setup!A2="","",Setup!A2)')]
  sheet.print.printArea='A1:E15'
  snapshot.worksheets.push({...structuredClone(sheet),id:randomUUID(),name:'Setup',visibility:'veryHidden',cells:[cell('A1','{{PAYMENT_TERMS}}'),cell('A2','{{OPTIONAL_NOTE}}')],print:{...sheet.print,printArea:undefined}})
  const fields=inferOfficeTemplateRouting(snapshot).fields
  for(const field of fields){field.required=field.name!=='OPTIONAL_NOTE';field.type=/(?:QTY|PRICE)$/.test(field.name)?'number':field.name==='INVOICE_DATE'?'date':'plainText'}
  const template={...templateBundle(),family:'spreadsheet' as const,name:'Invoice',snapshot:recalculateSpreadsheet(snapshot).snapshot,fields,slideRecipes:[],requiredEvidence:[]}
  const values:Record<string,{valueType:string;value:string|number|null}>={CUSTOMER:{valueType:'string',value:'Example Customer Limited'},ADDRESS:{valueType:'string',value:'12 Example Road'},INVOICE_DATE:{valueType:'date',value:'2026-01-15T00:00:00.000Z'},SERVICE:{valueType:'string',value:'Monthly service'},SERVICE_QTY:{valueType:'number',value:1},SERVICE_PRICE:{valueType:'number',value:1200},HARDWARE:{valueType:'string',value:'Hardware'},HARDWARE_QTY:{valueType:'number',value:2},HARDWARE_PRICE:{valueType:'number',value:150},PAYMENT_TERMS:{valueType:'string',value:'Net 30, confirmed'},OPTIONAL_NOTE:{valueType:'blank',value:null}}
  const requests: Array<{ responseSchema?: Record<string, unknown>; systemPrompt?: string }> = []
  const provider={async *stream(request: typeof requests[number]){requests.push(request);yield{type:'text_delta',text:JSON.stringify({title:'Invoice',values})}}}
  return {template,values,provider,snapshot,requests}
}

describe('[COMP:api/office-generation] mapped invoice template',()=>{
  it('admits, fills and reopens an invoice with exact mappings, formulas, branding and blank-safe optional text',async()=>{
    const f=fixture()
    const compiled=await compileOfficeTemplate({authoringPath:'upload',draft:f.template,resources:[]})
    expect(compiled.receipt.diagnostics).toEqual([])
    expect(compiled.bundle?.status).toBe('admitted')
    const result=await generateSpreadsheetFromTemplate({template:compiled.bundle!,provider:f.provider as never,model:'test',artifactId:f.snapshot.artifactId,workspaceId:f.snapshot.workspaceId,templateVersionId:f.template.id,outcome:'Populate the confirmed invoice',audience:'Customer'})
    const cells=result.worksheets[0]!.cells
    expect(cells.find(c=>c.address==='A1')?.value).toBe('Example Studio')
    expect(cells.find(c=>c.address==='A3')?.value).toBe('Example Customer Limited')
    expect(cells.find(c=>c.address==='E10')).toMatchObject({formula:'SUM(E7:E8)',calculatedValue:1500})
    expect(cells.find(c=>c.address==='A13')?.calculatedValue).toBe('')
    const exported=await exportOfficeSpreadsheet(result)
    const reopened=await importOfficeSpreadsheet(exported.bytes,{artifactId:result.artifactId,workspaceId:result.workspaceId,templateVersionId:f.template.id,locale:'en-US',defaultLanguage:'en-US',title:'Invoice'})
    expect(reopened.ok).toBe(true)
    expect(reopened.snapshot?.family==='spreadsheet' && reopened.snapshot.worksheets[1]?.visibility).toBe('veryHidden')
  })
  it('constrains generated values to admitted field types with explicit blank recovery',async()=>{
    const f=fixture()
    await generateSpreadsheetFromTemplate({template:f.template,provider:f.provider as never,model:'test',artifactId:f.snapshot.artifactId,workspaceId:f.snapshot.workspaceId,templateVersionId:f.template.id,outcome:'Populate the invoice',audience:'Customer'})
    const shape=(valueType:string,type:string)=>({type:'object',additionalProperties:false,properties:{valueType:{type:'string',enum:[valueType]},value:{type}},required:['valueType','value']})
    const blank=shape('blank','null')
    expect(f.requests[0]?.systemPrompt).toContain('plainText requires string (even for numeric-looking facts)')
    expect(f.requests[0]?.responseSchema).toMatchObject({type:'object',additionalProperties:false,required:['title','values'],properties:{values:{type:'object',additionalProperties:false,required:Object.keys(f.values).sort(),properties:{
      CUSTOMER:{anyOf:[shape('string','string'),blank]},
      SERVICE_QTY:{anyOf:[shape('number','number'),blank]},
      INVOICE_DATE:{anyOf:[shape('date','string'),blank]},
      OPTIONAL_NOTE:{anyOf:[shape('string','string'),blank]},
    }}}})
  })
  it('preserves numeric-looking plain text and still recalculates existing arithmetic',async()=>{
    const f=fixture()
    f.template.fields=f.template.fields.map(field=>({...field,type:'plainText' as const}))
    for(const [name,value] of Object.entries(f.values)) if(value.valueType!=='blank') f.values[name]={valueType:'string',value:String(value.value)}
    f.values.CUSTOMER={valueType:'string',value:'000123'}
    const result=await generateSpreadsheetFromTemplate({template:f.template,provider:f.provider as never,model:'test',artifactId:f.snapshot.artifactId,workspaceId:f.snapshot.workspaceId,templateVersionId:f.template.id,outcome:'Populate invoice',audience:'Customer'})
    expect(result.worksheets[0]!.cells.find(cell=>cell.address==='A3')).toMatchObject({valueType:'string',value:'000123'})
    expect(result.worksheets[0]!.cells.find(cell=>cell.address==='E10')).toMatchObject({calculatedValue:1500})
  })
  it('keeps missing payment terms as required input rather than inventing due-on-receipt',async()=>{
    const f=fixture();f.values.PAYMENT_TERMS={valueType:'blank',value:null}
    await expect(generateSpreadsheetFromTemplate({template:f.template,provider:f.provider as never,model:'test',artifactId:f.snapshot.artifactId,workspaceId:f.snapshot.workspaceId,templateVersionId:f.template.id,outcome:'Populate invoice',audience:'Customer'})).rejects.toMatchObject({fields:['PAYMENT_TERMS']})
    expect(JSON.stringify(f.template)).not.toContain('Due on receipt')
  })
})
