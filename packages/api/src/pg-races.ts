import type {Pool} from 'pg';
import {finished,type Race,type RaceStore} from './puzzle-race';
import {HttpError} from './http/errors';

export function postgresRaces(pool:Pool):RaceStore{
  return {
    async create(row,now){
      await pool.query('DELETE FROM puzzle_races WHERE expires_at <= $1',[new Date(now)]);
      const old=await pool.query<{state:Race}>('SELECT state FROM puzzle_races WHERE host_id=$1',[row.host.id]);
      const prior=old.rows[0]?.state;
      if(prior&&finished(prior,now))await pool.query('UPDATE puzzle_races SET host_id=NULL WHERE code=$1',[prior.code]);
      const result=await pool.query('INSERT INTO puzzle_races(code,host_id,state,expires_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [row.code,row.host.id,row,new Date(row.expires)]);
      return result.rowCount===1;
    },
    async get(code){
      const result=await pool.query<{state:Race}>('SELECT state FROM puzzle_races WHERE code=$1',[code]);
      return result.rows[0]?.state;
    },
    async update(code,apply){
      const client=await pool.connect();
      try{
        await client.query('BEGIN');
        const result=await client.query<{state:Race}>('SELECT state FROM puzzle_races WHERE code=$1 FOR UPDATE',[code]);
        if(!result.rows[0])throw HttpError.notFound('No available race');
        const row=apply(result.rows[0].state);
        await client.query('UPDATE puzzle_races SET state=$2, expires_at=$3 WHERE code=$1',[code,row,new Date(row.expires)]);
        await client.query('COMMIT');
        return row;
      }catch(error){
        await client.query('ROLLBACK');throw error;
      }finally{client.release();}
    },
  };
}
