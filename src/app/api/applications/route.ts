import { NextResponse } from 'next/server';
import { requireInternalUser } from '@/lib/server/auth';
import { createApplication, listApplications, outstandingApplicationDocuments } from '@/lib/repositories/applications-postgres';
import { applicationHttpError } from '@/lib/server/application-http';
import { applicationListFilters } from '@/lib/application-list';
export async function GET(request: Request) {
    try { const user=await requireInternalUser(request);const p=new URL(request.url).searchParams;const page=Math.min(100000,Math.max(1,Math.floor(Number(p.get('page'))||1)));const result=await listApplications(user,p.get('search')||'',page,{...applicationListFilters(p,user.id),limit:Number(p.get('limit'))||25});
        const left=new Map<string,number>(),review=new Map<string,number>();const add=(counts:Map<string,number>,id:string)=>counts.set(id,(counts.get(id)??0)+1);
        for(const item of await outstandingApplicationDocuments(user,result.data.map((row:any)=>row.id))){add(left,item.applicationId);if(item.status==='PENDING')add(review,item.applicationId);}
        return NextResponse.json({...result,data:result.data.map((row:any)=>({...row,documentsLeft:left.get(row.id)??0,documentsToReview:review.get(row.id)??0}))}); } catch(error){return applicationHttpError(error);}
}
export async function POST(request: Request) {
    try {const user=await requireInternalUser(request);const result=await createApplication(user,await request.json().catch(()=>null));return NextResponse.json(result.record,{status:result.replayed?200:201});}catch(error){return applicationHttpError(error);}
}
