import React from 'react';
import { Widget } from '../ChatWindow';
import Calculation from './Calculation';

const Renderer = ({ widgets }: { widgets: Widget[] }) => {
  return widgets.map((widget, index) => {
    switch (widget.widgetType) {
      case 'calculation_result':
        return (
          <Calculation
            expression={widget.params.expression}
            result={widget.params.result}
            key={index}
          />
        );
      default:
        return null;
    }
  });
};

export default Renderer;
