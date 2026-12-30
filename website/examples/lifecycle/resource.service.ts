import { BackgroundTasks, Injectable } from 'dou-bot';

@Injectable()
export class PulseService {
  ticks = 0;

  constructor(tasks: BackgroundTasks) {
    tasks.schedule('example.pulse', {
      schedule: { intervalMs: 1000 },
      run: ({ signal }) => {
        if (!signal.aborted) this.ticks++;
      },
    });
  }
}
