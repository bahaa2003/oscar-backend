'use strict';
const mongoose=require('mongoose');
const express=require('express');
const {User}=require('../modules/users/user.model');
const Group=require('../modules/groups/group.model');
const mfa=require('../shared/utils/googleMfaDisable');
let server,url,user;
beforeAll(async()=>{
    await mongoose.connect(process.env.MONGO_TEST_URI);
    const group=await Group.create({name:'Google MFA required',percentage:10,isActive:true});
    user=await User.create({name:'Google Owner',email:'mfa-required@example.test',googleId:'google-required',role:'CUSTOMER',status:'ACTIVE',verified:true,isTwoFactorEnabled:true,groupId:group._id,phone:'+201012345678',country:'EG',currency:'USD',profileCompletedAt:new Date()});
    const app=express();app.use((req,res,next)=>{req.user={_id:user._id};next();});
    app.post('/request',mfa.request);app.post('/confirm',mfa.confirm);
    app.use((error,req,res,next)=>res.status(error.statusCode||500).json({code:error.code}));
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});url=`http://127.0.0.1:${server.address().port}`;
});
afterAll(async()=>{await new Promise(resolve=>server.close(resolve));await mongoose.disconnect();});
const post=path=>new Promise((resolve,reject)=>{
    const request=require('node:http').request(url+path,{method:'POST'},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});
    request.on('error',reject);request.end();
});
test('Google account MFA cannot be disabled',async()=>{
    expect(await post('/request')).toBe(422);
    expect(await post('/confirm')).toBe(422);
    expect((await User.findById(user._id)).isTwoFactorEnabled).toBe(true);
});
